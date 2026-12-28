import type { Prisma } from "@prisma/client";
import { readOrderCasesForOrders } from "@packages/utils/order-case-rows";
// Row 693, the release half: the money an order's cases were holding is released
// once, when the last open case closes.
//
// Written inside the caller's transaction rather than in a job, because a job
// that read "no open cases" and then wrote would be reading a state another
// transaction can change underneath it. The one path on this tree that closes a
// case is `decideCase`, and it runs the release in the transaction that closed
// the case and cleared the order's mark, so the count and the write see the same
// rows.
//
// "Last" is counted, not stored. A stored count on the order would need every
// path that opens, decides or reopens a case to maintain it, and one miss would
// hold an order for ever or release it early with nothing that repairs it. The
// statuses counted are the two that mean a case is still being worked: a decided
// row is not holding anything, and `closed` - which the transition table allows
// but no code in this tree writes - is treated the same way, so a row in it
// cannot hold an order for ever either.
//
// The release is once per order, not once per case cycle. After a release the
// order is unfrozen and case-free, so a new case can open on it and freeze it
// again; a per-cycle release would then pay the same earning twice, and the
// seller's earning is one ledger row per order.
//
// Nothing is written when the earning is unknown. Writing a zero there would say
// the seller is owed nothing, which is the direction that must never happen: the
// fee marker is what separates a waived commission from a fee write that never
// landed.
import { unset } from "@packages/libs/mongo/unset";
import { HOLDING_CASE_STATUSES } from "./case-rules";
import { orderMoneyOf } from "@packages/utils/order-money";
// The tokens the admin queue turns into sentences, imported rather than repeated:
// two spellings of one reason is how a screen and the record start disagreeing.
import {
  RELEASE_REFUSED_EARNING_UNKNOWN,
  RELEASE_REFUSED_FEE_ABOVE_KEPT,
} from "@packages/utils/release-refusal";
import { isWriteConflict } from "@packages/utils/write-conflict";

export type ReleaseOutcome =
  | { released: true; amountMinor: number; reason: "released" }
  | {
      released: false;
      amountMinor: 0;
      reason:
        | "cases_open"
        | "order_missing"
        | "already_released"
        | typeof RELEASE_REFUSED_EARNING_UNKNOWN
        | typeof RELEASE_REFUSED_FEE_ABOVE_KEPT
        | "attempt_failed";
    };

// The two case statuses that mean a case is still holding the order. Defined in case-rules.ts,
// beside the transition table they have to agree with, and re-exported here because this module
// is where five readers import them from; the definition is what they need, not this path.
export { HOLDING_CASE_STATUSES } from "./case-rules";

/**
 * The case refund statuses that mean a case has money reserved on the order.
 *
 * Named here because a second route now asks the same question: the lost-chargeback close
 * in reconciliation.ts assigns the pooled refunded figure from the settled marker, and it
 * has to know whether more than one case is holding money in it.
 *
 * This list is not the only copy, and the others are further away than the two guards in
 * case-decision.ts. The same four statuses are spelled inline at case-decision.ts:640 and
 * :1700, at dispute-stamp-sweep.ts:114, at order-expiry-decision.ts:236 with "disputed"
 * added, and inverted as `notIn` at orders.ts:2489 and :2728. Six copies is why the name
 * exists; the ones that are not this constant should adopt it when they are next touched,
 * so a seventh value cannot land in five places and miss two.
 */
export const RESERVATION_HOLDING_REFUND_STATUSES = [
  "pending",
  "manual",
  "manual_pending",
  "unverified",
] as const;

/**
 * The clause that lets a release lower an order's refunded figure only on a state a
 * reservation can sit in (row 2035).
 *
 * The two releases in case-decision.ts and the shared helper in order-refund-record.ts all
 * subtract from `refundedMinor`, which is a reservation while a refund is queued and is
 * money that went back once the row reads "refunded" - and `netRevenueOf` prices a
 * "refunded" row from that field before it looks at the settled marker, so lowering it
 * there raises revenue on every reader. The list is the code's own list of holding states,
 * not a second copy of it, so a value added to the vocabulary is refused until someone
 * decides it belongs.
 *
 * The read value comes back in the clause when it trims to a member. That is not a
 * widening of the four: it is the compare-and-set the sibling exit already uses. The
 * status clear after a lost-chargeback decision (case-decision.ts:1777) matches the value
 * the transaction read rather than the literal its gate trims to, so on a stored
 * "manual_pending " that write matches itself - not a literal that accepted the padding.
 * A clause of bare literals would refuse a release on that same row, so the exact stored
 * string is added here when, and only when, its trimmed form is one of the four;
 * "refunded" can never get in this way.
 */
export const reservationHoldingStatusClause = (readStatus: unknown): { in: string[] } => {
  const raw = String(readStatus ?? "");
  const holding = RESERVATION_HOLDING_REFUND_STATUSES as readonly string[];
  const values = [...holding];
  if (raw !== raw.trim() && holding.includes(raw.trim())) values.push(raw);
  return { in: values };
};

/** The guard that makes the release once per order, for any model of the write. */
export const notYetReleasedWhere = () => unset("releasedMinor");

export const releaseOrderMoneyIfLastCaseClosed = async (input: {
  tx: Prisma.TransactionClient;
  orderId: string;
  caseId: string;
  now: Date;
}): Promise<ReleaseOutcome> => {
  // Read in both types the column holds: a live case whose orderId is a string would
  // otherwise count as no case, and this release would pay out over it. The status half
  // only, deliberately - the reservation statuses are a different question, asked by the
  // close and the settle routes.
  const stillOpen = await countOrderCasesWhere(input.tx, input.orderId, (row) =>
    (HOLDING_CASE_STATUSES as readonly string[]).includes(String(row.status)),
  );
  if (Number(stillOpen) > 0) {
    // Not a refusal: the order is held, not stuck. A mark an earlier attempt left is
    // cleared here, because the row would otherwise go on saying why it was refused
    // after the answer moved on - measured: mark earning_unknown, open a new case,
    // ask again, and the row still read earning_unknown while the answer was
    // cases_open, with nothing on it saying the reason was stale.
    await writeReleaseMark(input.tx, { orderId: input.orderId, caseId: input.caseId, now: input.now, reason: null });
    return { released: false, amountMinor: 0, reason: "cases_open" };
  }

  const order = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      total: true,
      paymentMethod: true,
      platformFeeMinor: true,
      platformFeeRecordedAt: true,
      platformFeeKeptAt: true,
      refundedMinor: true,
      refundSettledMinor: true,
      refundStatus: true,
      refundUnattributedAt: true,
      releasedMinor: true,
    },
  });
  if (!order) return { released: false, amountMinor: 0, reason: "order_missing" };
  if ((order as any).releasedMinor !== null && (order as any).releasedMinor !== undefined) {
    return { released: false, amountMinor: 0, reason: "already_released" };
  }

  const money = orderMoneyOf(order);
  // The mark is written from here rather than only from the post-commit path: this
  // function is what the decision's own transaction runs, so a refusal on the request
  // path used to leave the row unmarked until the next sweep got round to it, and a
  // deploy that never swept left it unmarked for good.
  if (money.sellerEarning === null) {
    await writeReleaseMark(input.tx, {
      orderId: input.orderId,
      caseId: input.caseId,
      now: input.now,
      reason: RELEASE_REFUSED_EARNING_UNKNOWN,
    });
    return { released: false, amountMinor: 0, reason: RELEASE_REFUSED_EARNING_UNKNOWN };
  }
  const amountMinor = Math.round(money.sellerEarning * 100);
  if (!Number.isFinite(amountMinor) || amountMinor < 0) {
    // A different refusal from the one above, and the record now says so. The fee
    // is recorded here - an order a coupon took to zero still carries its full fee
    // (order-money.ts:111-117) - so the earning is negative because the fee is
    // bigger than what the order kept. Writing "earning_unknown" made the admin
    // queue tell an operator no fee was recorded on an order that has one, and sent
    // them looking for a missing field instead of the coupon that zeroed the order.
    // The non-finite arm cannot come out of two stored finite numbers; it is refused
    // here rather than rounded, and it reads as the same cause.
    await writeReleaseMark(input.tx, {
      orderId: input.orderId,
      caseId: input.caseId,
      now: input.now,
      reason: RELEASE_REFUSED_FEE_ABOVE_KEPT,
    });
    return { released: false, amountMinor: 0, reason: RELEASE_REFUSED_FEE_ABOVE_KEPT };
  }

  // The count is read: a second release, from a retry or from another case that
  // closed in the same breath, matches nothing rather than writing over the first.
  const taken = await input.tx.orders.updateMany({
    where: { id: input.orderId, AND: [notYetReleasedWhere()] },
    // A release clears the mark a refused attempt left, so the row does not read as
    // stuck after the money has been recorded.
    data: {
      releasedMinor: amountMinor,
      releaseNumber: 1,
      releaseRefusedAt: null,
      releaseRefusedReason: null,
      releaseRefusedCaseId: null,
    },
  });
  if (taken?.count !== 1) return { released: false, amountMinor: 0, reason: "already_released" };

  await input.tx.case_events.create({
    data: {
      caseId: input.caseId,
      at: input.now,
      actorType: "system",
      kind: "release_recorded",
      amountMinor,
    },
  });
  return { released: true, amountMinor, reason: "released" };
};

// ---------------------------------------------------------------------------
// The second and third layers of the same release.
//
// The attempt inside the decision's transaction is the fast path, and it is the
// only one that sees the state the decision just wrote. What it cannot see is a
// close another transaction committed at the same moment: each counts the other's
// case as still open, because a transaction reads the snapshot it started on. Two
// closes at once would then release nothing, and a lost release holds a seller's
// money with nothing on any screen saying why - as wrong as paying twice.
//
// So the release is asked for twice more. Both are safe because the guard is the
// write's own condition: once immediately after the decision commits, where both
// closes are visible, and once from a sweep, for the window where the process died
// between the commit and that second attempt. The count read inside the transaction
// stays exactly as it is - it is not what decides, it is the cheap first answer.
import { createLogger } from "@packages/libs/logs/structured-logger";
import { countOrderCasesWhere } from "./order-case-rows";

// Required lazily rather than imported: the guard itself is pure, and the specs that
// drive it must not construct a Prisma client, which needs a DATABASE_URL they do not
// have. Only the two paths that own a transaction reach for the client.
const prismaClient = (): any => require("@packages/libs/prisma").default;

const logger = createLogger("order-service");

// Mongo's answer to two transactions writing the same document, spelled the way
// `order-refund-record.ts` spells it. Not imported from there on purpose: that module
// imports the Prisma client at the top, and this one must not.


/** A transaction runner, injectable so a spec can drive these without a store. */
export type ReleaseTransaction = (work: (tx: Prisma.TransactionClient) => Promise<ReleaseOutcome>) => Promise<ReleaseOutcome>;

const runner = (transaction?: ReleaseTransaction): ReleaseTransaction =>
  transaction ?? ((work) => prismaClient().$transaction(work));

export type ReleaseAttempt = {
  orderId: string;
  caseId: string;
  now: Date;
  transaction?: ReleaseTransaction;
};

/** The refusals a person has to settle, as opposed to the ones that resolve themselves. */
const REFUSALS_A_PERSON_OWES = new Set([
  RELEASE_REFUSED_EARNING_UNKNOWN,
  // A fee bigger than what the order kept is the same kind of debt to a person as a
  // missing fee: nothing pays out until someone looks at the order. Left out of this
  // set, the sweep logged it as "nothing to do" and the refusal read as resolved.
  RELEASE_REFUSED_FEE_ABOVE_KEPT,
  "order_missing",
]);

/**
 * The refusal mark on the order: why a person owes this one, which case's close
 * asked, and when it asked. `reason: null` clears it.
 *
 * Written with the caller's own client, so the request path writes it inside the
 * transaction that closed the case - a mark that survived a rolled-back decision
 * would describe a close that never happened. Never throws: the refusal is already
 * logged, and a mark that could not be written must not turn into a failed sweep or
 * a failed decision.
 *
 * The first shape of this write was `where: { id, releaseRefusedReason: { not:
 * reason } }`, so that a reason already on the row was not rewritten. On Mongo a
 * filter on an optional field matches nothing for a row that has never carried it,
 * and every order starts unmarked: measured on a replica set, the mark never landed
 * once - earning_unknown, null/null on the row, a second attempt, still null, and
 * still null with the fee recorded and the money released. The condition was there to
 * save a write, and it cost the whole feature. The where is the id and nothing else.
 */
const writeReleaseMark = async (
  db: any,
  input: { orderId: string; caseId: string; now: Date; reason: string | null },
): Promise<void> => {
  try {
    await db.orders.updateMany({
      // Clearing only touches a row that carries a mark, so a sweep over orders that
      // were never refused does not write to them. A stamp always writes: the row is
      // the one just read, and it is the write that puts the mark there.
      where:
        input.reason === null
          ? { id: input.orderId, AND: [{ releaseRefusedReason: { isSet: true } }] }
          : { id: input.orderId },
      data:
        input.reason === null
          ? { releaseRefusedAt: null, releaseRefusedReason: null, releaseRefusedCaseId: null }
          : {
              releaseRefusedAt: input.now,
              releaseRefusedReason: input.reason,
              releaseRefusedCaseId: input.caseId,
            },
    });
  } catch (error: any) {
    logger.warning(
      `[case-release] order ${input.orderId} case ${input.caseId}: the refusal mark could not be written (${input.reason ?? "cleared"}): ${error?.message ?? error}`,
    );
  }
};

/**
 * Ask for the release again, in a transaction of its own, after the decision that
 * closed the case has committed.
 *
 * It never throws: the decision is already committed and recorded, and turning a
 * failed second attempt into an error would tell an admin their decision failed
 * when it did not. A refusal here is reported as `attempt_failed` rather than as
 * one of the store's own answers, so a log reader can tell the two apart, and the
 * sweep is what retries.
 *
 * Every answer is logged with the order and the case. A refusal used to be returned
 * and dropped, so an order that had vanished left no line at all, while the harmless
 * write conflict - two closes colliding, which the sweep takes again - logged at
 * ERROR with a stack and read as the fault.
 */
export const releaseOrderMoneyAfterCommit = async (input: ReleaseAttempt): Promise<ReleaseOutcome> => {
  try {
    const outcome = await runner(input.transaction)((tx) =>
      releaseOrderMoneyIfLastCaseClosed({
        tx,
        orderId: input.orderId,
        caseId: input.caseId,
        now: input.now,
      }),
    );
    if (outcome.released) {
      logger.info(
        `[case-release] released ${outcome.amountMinor} minor units on order ${input.orderId} after case ${input.caseId} closed`,
      );
      return outcome;
    }
    if (REFUSALS_A_PERSON_OWES.has(outcome.reason)) {
      logger.warning(
        `[case-release] order ${input.orderId} case ${input.caseId}: refused, ${outcome.reason} - a person has to settle this one`,
      );
      return outcome;
    }
    logger.info(
      `[case-release] order ${input.orderId} case ${input.caseId}: ${outcome.reason}, nothing to do`,
    );
    return outcome;
  } catch (error: any) {
    if (isWriteConflict(error)) {
      // Not a fault: another transaction wrote the same order at the same moment. The
      // sweep asks again, and the guard is what stops the second write.
      logger.info(
        `[case-release] order ${input.orderId} case ${input.caseId}: write conflict, the sweep retries`,
      );
      return { released: false, amountMinor: 0, reason: "attempt_failed" };
    }
    logger.error(
      `[case-release] order ${input.orderId} case ${input.caseId}: attempt failed, the sweep retries: ${error?.message ?? error}`,
    );
    return { released: false, amountMinor: 0, reason: "attempt_failed" };
  }
};

/**
 * The instant this mechanism went live, read from the environment at deploy.
 *
 * Everything decided before it is out of the sweep's scope, and that is deliberate:
 * those orders' money was handled by the time-based earning path, and whether it was
 * paid, held or stranded was never measured. Stamping them released would assert a
 * fact about money that nothing checked. The historical set is a report instead -
 * `releaseSweepBacklog` - and backfilling it is a decision, not a side effect of a
 * cron.
 *
 * Unset means the sweep takes nothing and says so, which is the safe direction: a
 * deploy that forgets to set it leaves a release unrecorded (the guard makes a later
 * run safe) rather than rewriting history.
 */
export const releaseSweepStart = (raw: string | undefined = process.env.CASE_RELEASE_SWEEP_START): Date | null => {
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Why the bound is missing, when it is: "unset" is a deploy that has not gone live,
 * "unparseable" is a deploy with a typo in it. Both take nothing, and they are not
 * the same fact - one is a mechanism that is off, the other is a mechanism that is
 * on and misconfigured - so the run records which it was instead of one warning.
 */
export const releaseSweepStartProblem = (
  raw: string | undefined = process.env.CASE_RELEASE_SWEEP_START,
): "unset" | "unparseable" | null => {
  if (!raw) return "unset";
  return Number.isNaN(new Date(raw).getTime()) ? "unparseable" : null;
};

/** How many decided cases one sweep run reads while it looks for work. */
export const RELEASE_SWEEP_PAGE = 200;

/** How many pages one run reads before it stops looking. */
export const RELEASE_SWEEP_MAX_PAGES = 20;

/** How many orders one sweep run will ask about. */
export const RELEASE_SWEEP_BATCH = 50;

export type ReleaseSweepResult = {
  /** Orders whose release this run recorded, with the amount it recorded. */
  released: Array<{ orderId: string; amountMinor: number }>;
  /** Orders the run asked about and did not release, with the store's own answer. */
  skipped: Array<{ orderId: string; reason: string }>;
  /**
   * Why the run took nothing, when it took nothing for want of a bound: the deploy
   * instant is missing or unreadable. null on a run that actually looked. A run that
   * reports zero released with a null problem means it looked and found no work, which
   * is a different thing from a run that could not look at all.
   */
  problem: "unset" | "unparseable" | null;
  /** The instant the selection was bounded on, when the run looked. */
  start: Date | null;
};

/**
 * The safety net: an order whose last case closed and whose money was never
 * released gets released by a job, not only by the request that happened to close
 * the case.
 *
 * Selected by whether the release happened, not by age. The first version of this
 * looked at cases decided in the last seven days and took the newest of them, which
 * had two holes: a case decided eight days ago with no release was reachable by no
 * code path at all, and already-released orders ate the batch - with sixty orders in
 * the window and a batch of fifty, the ten oldest were never reached, run after run.
 * Age is not a proxy for needing work. "The order has no release" is.
 *
 * So: decided cases, oldest first, paged, keeping only orders whose `releasedMinor` is
 * still unset, until `limit` orders have been found or the cases run out. The release
 * attempt itself decides whether anything is owed, and the guard makes a second run a
 * no-op, so a wider selection costs reads and never a second payment.
 */
export const releaseClosedCaseOrders = async (input: {
  db?: any;
  now?: Date;
  limit?: number;
  transaction?: ReleaseTransaction;
  /** The instant this mechanism went live; cases decided before it are out of scope. */
  start?: Date | null;
  /** The attempt itself, injectable so a spec can answer per order. */
  attempt?: (input: ReleaseAttempt) => Promise<ReleaseOutcome>;
} = {}): Promise<ReleaseSweepResult> => {
  const attempt = input.attempt ?? releaseOrderMoneyAfterCommit;
  const db = input.db ?? prismaClient();
  const now = input.now ?? new Date();
  const limit = input.limit ?? RELEASE_SWEEP_BATCH;
  const start = input.start === undefined ? releaseSweepStart() : input.start;
  if (!start) {
    const problem = (input.start === undefined ? releaseSweepStartProblem() : null) ?? "unset";
    if (problem === "unparseable") {
      logger.error(
        `[case-release-sweep] CASE_RELEASE_SWEEP_START is set to "${String(process.env.CASE_RELEASE_SWEEP_START)}", which is not a date, so this run took nothing: a typo in the deploy is not the same as a deploy that has not gone live, and no order is released while it stands`,
      );
    } else {
      logger.error(
        "[case-release-sweep] CASE_RELEASE_SWEEP_START is not set, so this run took nothing: a case decided before this mechanism existed must not be stamped released by a cron, and no order can be released until a deploy sets the instant the mechanism went live",
      );
    }
    return { released: [], skipped: [], problem, start: null };
  }

  const orders: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < RELEASE_SWEEP_MAX_PAGES && orders.length < limit; page += 1) {
    const decided = await db.order_cases.findMany({
      // Only cases decided since the mechanism went live. Age is not the filter -
      // the bound is the deploy instant, and it is a constant, not a window.
      where: { status: "decided", decidedAt: { gte: start } },
      orderBy: [{ decidedAt: "asc" }, { id: "asc" }],
      take: RELEASE_SWEEP_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, orderId: true },
    });
    if (!decided?.length) break;
    cursor = decided[decided.length - 1].id;

    const ids = Array.from(new Set(decided.map((row: any) => row.orderId))) as string[];
    const unreleased = await db.orders.findMany({
      // Through the guard, not a bare `releasedMinor: null`: the column is new,
      // so every order written before it has the field absent, and a literal
      // null matches neither absent nor set-to-null. That shape does not throw -
      // it selects nothing, and the sweep would look wired and release nothing.
      where: { id: { in: ids }, AND: [notYetReleasedWhere()] },
      select: { id: true },
    });
    const wanted = new Set((unreleased ?? []).map((row: any) => row.id));
    for (const row of decided) {
      if (!wanted.has(row.orderId)) continue;
      if (orders.includes(row.orderId)) continue;
      orders.push(row.orderId);
      if (orders.length >= limit) break;
    }
    if (decided.length < RELEASE_SWEEP_PAGE) break;
  }

  // The newest decided case per order is the close whose event the release is recorded
  // against, so it is read once for the whole batch rather than per order.
  const newestByOrder = new Map<string, string>();
  if (orders.length) {
    // Both types of `orderId`, then the newest per order in memory: a decided case the typed
    // read cannot see left the order out of this map, and the sweep then skipped it as
    // `no_decided_case` - the withhold direction of the same defect.
    const newest = (await readOrderCasesForOrders(db, orders)).filter(
      (row: any) => String(row.status) === "decided",
    );
    newest.sort(
      (a: any, b: any) =>
        (b.decidedAt instanceof Date ? b.decidedAt.getTime() : 0) -
        (a.decidedAt instanceof Date ? a.decidedAt.getTime() : 0),
    );
    for (const row of newest) {
      if (!row?.orderId || !row?.id) continue;
      const orderId = String(row.orderId);
      if (newestByOrder.has(orderId)) continue;
      newestByOrder.set(orderId, String(row.id));
    }
  }

  const result: ReleaseSweepResult = { released: [], skipped: [], problem: null, start };
  for (const orderId of orders) {
    const caseId = newestByOrder.get(orderId);
    if (!caseId) {
      result.skipped.push({ orderId, reason: "no_decided_case" });
      continue;
    }
    const outcome = await attempt({ orderId, caseId, now, transaction: input.transaction });
    if (outcome.released) result.released.push({ orderId, amountMinor: outcome.amountMinor });
    else result.skipped.push({ orderId, reason: outcome.reason });
  }
  return result;
};

/**
 * How a sweep run should be recorded, given what it did.
 *
 * A run that could not look is not a run that found nothing: the job record used to
 * say Success with a warning line beside it whenever the bound was missing, which is
 * the "zero reads as fine" shape the fee-repair guard was built to close - a green
 * sweep every half hour while no order could be released at all. The two ways the
 * bound can be missing are named apart, because one is a deploy that has not gone
 * live and the other is a deploy with a typo in it.
 */
export const releaseSweepRunOutcome = (
  result: ReleaseSweepResult,
  raw: string | undefined = process.env.CASE_RELEASE_SWEEP_START,
): { status: "Success" | "Failed"; error?: string } => {
  if (result.problem === "unparseable") {
    return {
      status: "Failed",
      error: `CASE_RELEASE_SWEEP_START is set to ${JSON.stringify(raw)}, which is not a date: this run took nothing and no order is released while it stands`,
    };
  }
  if (result.problem === "unset") {
    return {
      status: "Failed",
      error:
        "CASE_RELEASE_SWEEP_START is not set: this run took nothing and no order can be released until a deploy sets the instant the mechanism went live",
    };
  }
  return { status: "Success" };
};

/**
 * The historical set, as a report and nothing else.
 *
 * Read-only on purpose: it lists the orders whose last case closed before this
 * mechanism existed and whose money was never released by it, with the three facts a
 * person needs to judge them - when the order was delivered, whether it is still
 * frozen, and whether the ledger already pays the seller. Nothing here writes, and
 * the sweep will not take these orders because its own bound stops it.
 *
 * It has to be able to size the debt, so it returns a count over the whole set beside
 * one page of rows, and the page carries a cursor. The first version returned a capped
 * first fifty with no cursor and no total, which cannot answer the only question it
 * exists to answer.
 */
export type ReleaseBacklogRow = {
  orderId: string;
  caseId: string;
  decidedAt: Date | null;
  deliveredAt: Date | null;
  frozen: boolean;
  /** "recorded" when the ledger already carries a row that pays the seller. */
  earning: "recorded" | "missing" | "unknown";
  /** Which row that was, when there is one. */
  earningEntryType: "sale_earning" | "cod_settlement" | null;
};

/**
 * The ledger entry types that pay a seller for an order.
 *
 * A card order's money becomes the seller's as `sale_earning` - the wallet's own name
 * for it, at packages/utils/seller-ledger.ts:45 - and a cash order's as `cod_settlement`
 * (case-decision.ts:461, orders.ts:4253). Both spellings matter: reading only
 * "cod_settlement" reports every card order as missing, and reading a type nothing
 * writes reports every order as missing. "Missing" is the answer that invites paying
 * someone twice, so this list is read off the writers rather than guessed - an earlier
 * draft of this report asked for "earning", which no writer in the tree emits.
 */
export const SELLER_PAYMENT_ENTRY_TYPES = ["sale_earning", "cod_settlement"] as const;

/** How many decided cases the report reads per batch. */
export const RELEASE_BACKLOG_PAGE = 200;

/**
 * How many batches one report reads. A cap rather than no cap, because this walks a
 * whole historical set; when it is reached the report says so and its total is a
 * floor, not a count.
 */
export const RELEASE_BACKLOG_MAX_PAGES = 500;

export type ReleaseBacklog = {
  /** Every order in the set, counted over all of it. A floor when `truncated`. */
  total: number;
  /** One page of it, from `cursor`. */
  rows: ReleaseBacklogRow[];
  /** Pass back to read the next page; null when this page reached the end. */
  nextCursor: string | null;
  /** True when the scan hit its batch cap, so `total` is a floor. */
  truncated: boolean;
};

export const releaseSweepBacklog = async (input: {
  db?: any;
  before?: Date | null;
  limit?: number;
  cursor?: string | null;
} = {}): Promise<ReleaseBacklog> => {
  const db = input.db ?? prismaClient();
  const before = input.before === undefined ? releaseSweepStart() : input.before;
  const limit = input.limit ?? RELEASE_SWEEP_BATCH;
  if (!before) return { total: 0, rows: [], nextCursor: null, truncated: false };

  const rows: ReleaseBacklogRow[] = [];
  let total = 0;
  let more = false;
  let lastIncluded: string | null = null;
  let pageCursor: string | undefined;
  let passedCursor = !input.cursor;
  let exhausted = false;

  for (let page = 0; page < RELEASE_BACKLOG_MAX_PAGES; page += 1) {
    const decided = await db.order_cases.findMany({
      where: { status: "decided", decidedAt: { lt: before } },
      orderBy: [{ decidedAt: "asc" }, { id: "asc" }],
      take: RELEASE_BACKLOG_PAGE,
      ...(pageCursor ? { cursor: { id: pageCursor }, skip: 1 } : {}),
      select: { id: true, orderId: true, decidedAt: true },
    });
    if (!decided?.length) {
      exhausted = true;
      break;
    }
    pageCursor = decided[decided.length - 1].id;

    // One read for the batch's orders and one for its ledger rows. The first version
    // asked per row, two round trips each, over a set whose size nobody knows yet.
    const ids = Array.from(new Set(decided.map((row: any) => row.orderId).filter(Boolean))) as string[];
    const orders = await db.orders.findMany({
      where: { id: { in: ids } },
      select: { id: true, deliveredAt: true, fundsFrozenAt: true, releasedMinor: true },
    });
    const byId = new Map((orders ?? []).map((order: any) => [order.id, order]));
    const paidBy = new Map<string, "sale_earning" | "cod_settlement">();
    let ledgerUnreadable = false;
    try {
      const payments = await db.ledger_entries.findMany({
        where: { orderId: { in: ids }, entryType: { in: [...SELLER_PAYMENT_ENTRY_TYPES] } },
        select: { orderId: true, entryType: true },
      });
      for (const payment of payments ?? []) {
        if (!payment?.orderId) continue;
        if (payment.entryType === "sale_earning" || payment.entryType === "cod_settlement") {
          paidBy.set(payment.orderId, payment.entryType);
        }
      }
    } catch (error: any) {
      ledgerUnreadable = true;
    }

    for (const row of decided) {
      if (!row?.orderId || !row?.id) continue;
      const order: any = byId.get(row.orderId);
      if (order && order.releasedMinor !== null && order.releasedMinor !== undefined) continue;
      total += 1;
      if (!passedCursor) {
        if (row.id === input.cursor) passedCursor = true;
        continue;
      }
      if (rows.length >= limit) {
        more = true;
        continue;
      }
      const entryType = paidBy.get(row.orderId) ?? null;
      rows.push({
        orderId: row.orderId,
        caseId: row.id,
        decidedAt: row.decidedAt ?? null,
        deliveredAt: order?.deliveredAt ?? null,
        frozen: order ? order.fundsFrozenAt !== null && order.fundsFrozenAt !== undefined : false,
        earning: entryType ? "recorded" : ledgerUnreadable ? "unknown" : order ? "missing" : "unknown",
        earningEntryType: entryType,
      });
      lastIncluded = row.id;
    }
    if (decided.length < RELEASE_BACKLOG_PAGE) {
      exhausted = true;
      break;
    }
  }

  return {
    total,
    rows,
    nextCursor: more ? lastIncluded : null,
    truncated: !exhausted,
  };
};

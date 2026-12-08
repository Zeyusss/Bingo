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
import { orderMoneyOf } from "@packages/utils/order-money";

export type ReleaseOutcome =
  | { released: true; amountMinor: number; reason: "released" }
  | {
      released: false;
      amountMinor: 0;
      reason: "cases_open" | "order_missing" | "already_released" | "earning_unknown" | "attempt_failed";
    };

/** The two case statuses that mean a case is still holding the order. */
export const HOLDING_CASE_STATUSES = ["open", "awaiting_seller"] as const;

/** The guard that makes the release once per order, for any model of the write. */
export const notYetReleasedWhere = () => unset("releasedMinor");

export const releaseOrderMoneyIfLastCaseClosed = async (input: {
  tx: any;
  orderId: string;
  caseId: string;
  now: Date;
}): Promise<ReleaseOutcome> => {
  const stillOpen = await input.tx.order_cases.count({
    where: { orderId: input.orderId, status: { in: [...HOLDING_CASE_STATUSES] } },
  });
  if (Number(stillOpen) > 0) return { released: false, amountMinor: 0, reason: "cases_open" };

  const order = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      total: true,
      paymentMethod: true,
      platformFeeMinor: true,
      platformFeeRecordedAt: true,
      refundedMinor: true,
      refundStatus: true,
      refundUnattributedAt: true,
      releasedMinor: true,
    },
  });
  if (!order) return { released: false, amountMinor: 0, reason: "order_missing" };
  if ((order as any).releasedMinor !== null && (order as any).releasedMinor !== undefined) {
    return { released: false, amountMinor: 0, reason: "already_released" };
  }

  const money = orderMoneyOf(order as any);
  if (money.sellerEarning === null) return { released: false, amountMinor: 0, reason: "earning_unknown" };
  const amountMinor = Math.round(money.sellerEarning * 100);
  if (!Number.isFinite(amountMinor) || amountMinor < 0) {
    return { released: false, amountMinor: 0, reason: "earning_unknown" };
  }

  // The count is read: a second release, from a retry or from another case that
  // closed in the same breath, matches nothing rather than writing over the first.
  const taken = await input.tx.orders.updateMany({
    where: { id: input.orderId, AND: [notYetReleasedWhere()] },
    // A release clears the mark a refused attempt left, so the row does not read as
    // stuck after the money has been recorded.
    data: { releasedMinor: amountMinor, releaseNumber: 1, releaseRefusedAt: null, releaseRefusedReason: null },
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

// Required lazily rather than imported: the guard itself is pure, and the specs that
// drive it must not construct a Prisma client, which needs a DATABASE_URL they do not
// have. Only the two paths that own a transaction reach for the client.
const prismaClient = (): any => require("@packages/libs/prisma").default;

const logger = createLogger("order-service");

// Mongo's answer to two transactions writing the same document, spelled the way
// `order-refund-record.ts` spells it. Not imported from there on purpose: that module
// imports the Prisma client at the top, and this one must not.
const isWriteConflict = (error: any): boolean => {
  const code = error?.code ?? error?.meta?.code;
  return code === "P2034" || /write conflict|deadlock/i.test(String(error?.message ?? ""));
};

/** A transaction runner, injectable so a spec can drive these without a store. */
export type ReleaseTransaction = (work: (tx: any) => Promise<ReleaseOutcome>) => Promise<ReleaseOutcome>;

const runner = (transaction?: ReleaseTransaction): ReleaseTransaction =>
  transaction ?? ((work) => prismaClient().$transaction(work));

export type ReleaseAttempt = {
  orderId: string;
  caseId: string;
  now: Date;
  transaction?: ReleaseTransaction;
  /** The client the refusal mark is written with, when the caller already has one. */
  db?: any;
};

/** The refusals a person has to settle, as opposed to the ones that resolve themselves. */
const REFUSALS_A_PERSON_OWES = new Set(["earning_unknown", "order_missing"]);

/**
 * Put the reason a release was refused on the order, so a reader looking at a held
 * order sees why instead of seeing the same row a release that never ran leaves.
 *
 * Written only for the refusals that need a person, and only when the reason changes:
 * the sweep asks every half hour, and a mark rewritten on every pass would be a write
 * per pass for no new information. Never throws - the refusal is already logged, and
 * a mark that could not be written must not turn into a failed sweep.
 */
const markRefused = async (input: ReleaseAttempt, reason: string): Promise<void> => {
  try {
    const db = input.db ?? prismaClient();
    await db.orders.updateMany({
      where: { id: input.orderId, releaseRefusedReason: { not: reason } },
      data: { releaseRefusedAt: input.now, releaseRefusedReason: reason },
    });
  } catch (error: any) {
    logger.warning(
      `[case-release] order ${input.orderId} case ${input.caseId}: refused (${reason}) and the mark could not be written: ${error?.message ?? error}`,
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
      await markRefused(input, outcome.reason);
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
    logger.warning(
      "[case-release-sweep] CASE_RELEASE_SWEEP_START is not set, so this run took nothing: a case decided before this mechanism existed must not be stamped released by a cron",
    );
    return { released: [], skipped: [] };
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
    const newest = await db.order_cases.findMany({
      where: { orderId: { in: orders }, status: "decided" },
      orderBy: { decidedAt: "desc" },
      select: { id: true, orderId: true },
    });
    for (const row of newest ?? []) {
      if (!row?.orderId || !row?.id) continue;
      if (newestByOrder.has(row.orderId)) continue;
      newestByOrder.set(row.orderId, row.id);
    }
  }

  const result: ReleaseSweepResult = { released: [], skipped: [] };
  for (const orderId of orders) {
    const caseId = newestByOrder.get(orderId);
    if (!caseId) {
      result.skipped.push({ orderId, reason: "no_decided_case" });
      continue;
    }
    const outcome = await attempt({ orderId, caseId, now, transaction: input.transaction, db });
    if (outcome.released) result.released.push({ orderId, amountMinor: outcome.amountMinor });
    else result.skipped.push({ orderId, reason: outcome.reason });
  }
  return result;
};

/**
 * The historical set, as a report and nothing else.
 *
 * Read-only on purpose: it lists the orders whose last case closed before this
 * mechanism existed and whose money was never released by it, with the three facts a
 * person needs to judge them - when the order was delivered, whether it is still
 * frozen, and whether the ledger already carries its earning row. Nothing here
 * writes, and the sweep will not take these orders because its own bound stops it.
 */
export type ReleaseBacklogRow = {
  orderId: string;
  caseId: string;
  decidedAt: Date | null;
  deliveredAt: Date | null;
  frozen: boolean;
  /** "recorded" when the ledger already carries the order's earning row. */
  earning: "recorded" | "missing" | "unknown";
};

export const releaseSweepBacklog = async (input: {
  db?: any;
  before?: Date | null;
  limit?: number;
} = {}): Promise<ReleaseBacklogRow[]> => {
  const db = input.db ?? prismaClient();
  const before = input.before === undefined ? releaseSweepStart() : input.before;
  const limit = input.limit ?? RELEASE_SWEEP_BATCH;
  if (!before) return [];

  const decided = await db.order_cases.findMany({
    where: { status: "decided", decidedAt: { lt: before } },
    orderBy: [{ decidedAt: "asc" }, { id: "asc" }],
    take: limit,
    select: { id: true, orderId: true, decidedAt: true },
  });

  const rows: ReleaseBacklogRow[] = [];
  for (const row of decided ?? []) {
    if (!row?.orderId || !row?.id) continue;
    const order = await db.orders.findUnique({
      where: { id: row.orderId },
      select: { id: true, deliveredAt: true, fundsFrozenAt: true, releasedMinor: true },
    });
    if (!order) {
      rows.push({ orderId: row.orderId, caseId: row.id, decidedAt: row.decidedAt ?? null, deliveredAt: null, frozen: false, earning: "unknown" });
      continue;
    }
    if (order.releasedMinor !== null && order.releasedMinor !== undefined) continue;
    let earning: ReleaseBacklogRow["earning"] = "unknown";
    try {
      const entry = await db.ledger_entries.findFirst({
        where: { orderId: row.orderId, entryType: "earning" },
        select: { id: true },
      });
      earning = entry ? "recorded" : "missing";
    } catch (error: any) {
      earning = "unknown";
    }
    rows.push({
      orderId: row.orderId,
      caseId: row.id,
      decidedAt: row.decidedAt ?? null,
      deliveredAt: order.deliveredAt ?? null,
      frozen: order.fundsFrozenAt !== null && order.fundsFrozenAt !== undefined,
      earning,
    });
  }
  return rows;
};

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
    data: { releasedMinor: amountMinor, releaseNumber: 1 },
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

/** A transaction runner, injectable so a spec can drive these without a store. */
export type ReleaseTransaction = (work: (tx: any) => Promise<ReleaseOutcome>) => Promise<ReleaseOutcome>;

const runner = (transaction?: ReleaseTransaction): ReleaseTransaction =>
  transaction ?? ((work) => prismaClient().$transaction(work));

export type ReleaseAttempt = {
  orderId: string;
  caseId: string;
  now: Date;
  transaction?: ReleaseTransaction;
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
    }
    return outcome;
  } catch (error: any) {
    logger.error(
      `[case-release] order ${input.orderId} was not released after case ${input.caseId} closed; the release sweep retries: ${error}`,
    );
    return { released: false, amountMinor: 0, reason: "attempt_failed" };
  }
};

/** How far back the sweep looks for a case that closed without a release. */
export const RELEASE_SWEEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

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
 * Driven from the cases rather than from the orders, because `releasedMinor` is
 * null on every order that never had a case and sweeping those would be a mass
 * write rather than a repair. A decided case in the window is evidence that a
 * close happened; the release attempt itself decides whether anything is owed,
 * and the guard makes a second run a no-op.
 */
export const releaseClosedCaseOrders = async (input: {
  db?: any;
  now?: Date;
  since?: Date;
  limit?: number;
  transaction?: ReleaseTransaction;
  /** The attempt itself, injectable so a spec can answer per order. */
  attempt?: (input: ReleaseAttempt) => Promise<ReleaseOutcome>;
} = {}): Promise<ReleaseSweepResult> => {
  const attempt = input.attempt ?? releaseOrderMoneyAfterCommit;
  const db = input.db ?? prismaClient();
  const now = input.now ?? new Date();
  const since = input.since ?? new Date(now.getTime() - RELEASE_SWEEP_WINDOW_MS);
  const limit = input.limit ?? RELEASE_SWEEP_BATCH;

  const decided = await db.order_cases.findMany({
    where: { status: "decided", decidedAt: { gte: since } },
    orderBy: { decidedAt: "desc" },
    take: limit * 4,
    select: { id: true, orderId: true },
  });

  // The newest decided case per order, because that is the close whose event the
  // release is recorded against.
  const newestPerOrder = new Map<string, string>();
  for (const row of decided ?? []) {
    if (!row?.orderId || !row?.id) continue;
    if (newestPerOrder.has(row.orderId)) continue;
    newestPerOrder.set(row.orderId, row.id);
    if (newestPerOrder.size >= limit) break;
  }

  const result: ReleaseSweepResult = { released: [], skipped: [] };
  for (const [orderId, caseId] of newestPerOrder) {
    const outcome = await attempt({
      orderId,
      caseId,
      now,
      transaction: input.transaction,
    });
    if (outcome.released) result.released.push({ orderId, amountMinor: outcome.amountMinor });
    else result.skipped.push({ orderId, reason: outcome.reason });
  }
  return result;
};

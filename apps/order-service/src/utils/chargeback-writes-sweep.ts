// A dispute decision that was committed and never applied to its orders.
//
// The Stripe dispute handler commits a closed decision to the dispute row before it
// touches the orders of the payment, and a throw in between is caught: the catch puts the
// event on the reconciliation queue under "dispute-closed-writes-failed", and the
// provider's retry heals it because the read sees the row's own state and the claim
// re-accepts. A hard crash in that window - SIGKILL, an OOM, a deploy - runs no catch. No
// queue entry is written, and if the provider's retry never comes the row is left decided
// with untouched orders and nothing in the queue naming it. The orders still read as
// ordinary paid orders: the reconciliation queue reads the orders, the hand-payout guard
// reads the orders, and the shipping gate reads the orders, so nothing in the system
// disagrees with a decision that never happened.
//
// This sweep closes that from the inside, with no provider call. The marker the claim
// writes is the whole record: `ordersWrittenAt` is set to null in the same write that
// commits the decision and to the time the writes landed, so a decided row carrying null
// is a crash and nothing else. The query needs no inference, and it has no false positives
// from superseded markers - there is only ever one marker per row, and the decision it
// belongs to is the row's own.
//
// It re-runs the writes rather than queueing them, and that is deliberate. A queue entry
// written here would be a second thing that can be lost: the marker write can itself fail,
// and a sweep that queued the row instead of applying it would leave the work waiting on a
// person who is not looking. The writes are the handler's own function
// (utils/chargeback-order-writes.ts), so a repair cannot apply a decision the handler
// would not, and they are all guarded: the stamp matches only an order with no stamp and
// no loss recorded for this dispute, the refund state only an order with no refund state
// worth keeping, and the wallet's chargeback rows are keyed per order and dispute with a
// claimed cap. Running them twice therefore writes nothing the second time.
//
// What it does not cover, stated rather than implied. It does not ask the provider
// anything, so a reinstatement that lands after a crashed close and before this run is
// re-applied as a loss - the row still reads "lost" and the reinstatement changes no
// column this sweep reads. That is the same shape a redelivery of the close has, and only
// the provider knows the money came back; the stamp sweep (utils/dispute-stamp-sweep.ts)
// is the one that asks. It also does not repair a row decided before the marker existed
// (see `legacy` below), and it does not cover a crash inside the wallet sync that landed
// the order writes: the marker is written after the sync returns, and the sync is quiet,
// so a sync that failed leaves the marker pending and the next run re-syncs.
import { createLogger } from "@packages/libs/logs/structured-logger";
import prisma from "@packages/libs/prisma";
import {
  applyClosedDisputeWrites,
  disputeDecisionAbsentWhere,
  disputeDecisionPendingWhere,
  markDisputeOrdersWritten,
} from "./chargeback-order-writes";

const logger = createLogger("order-service");

/**
 * How long a decided row is left alone before this sweep will touch it.
 *
 * A judgement, not a measurement. The window exists to keep the sweep out of the way of
 * the attempt that is still running: the handler's own write sequence lives in seconds,
 * its catch writes the queue entry in the same attempt, and the provider's retry after a
 * 500 arrives within seconds too. Fifteen minutes is longer than any of those by orders of
 * magnitude, and it is short enough that a crash is repaired inside the hour a person would
 * otherwise spend not knowing the decision never landed. Measured from `decidedAt`, which
 * the claim writes in the same update as the marker: the row's `updatedAt` moves on other
 * writes and would keep pushing the row back into grace.
 */
export const DISPUTE_WRITES_SWEEP_GRACE_MS = 15 * 60 * 1000;

/**
 * How many decided rows one run looks at.
 *
 * A judgement. The pending set is empty in the ordinary case - a crash is the only thing
 * that puts a row in it - so the cap is not there to bound a queue but to bound one run's
 * work if something systemic has gone wrong: twenty-five rows is at most twenty-five
 * payments re-read, a few writes each and a wallet sync per unsettled order. Oldest first,
 * because a decision that has been unapplied longest is the one whose orders have had the
 * most time to ship or be paid by hand.
 *
 * No page rotation is needed, and that is the difference from the dispute stamp sweep: a
 * row this run completes leaves the filter, because the marker stops being pending. So the
 * page advances by itself, and a row that could not be completed stays at the head where
 * the next run tries it again. The cost is that a row that can never be completed - a write
 * that always throws - holds a place on every page; a run does not let one bad row stop the
 * others (each payment is handled on its own), so it only starves the queue if more than
 * this many rows are stuck at once, and a row stuck that long is logged on every run with
 * the ids needed to settle it by hand.
 */
export const DISPUTE_WRITES_SWEEP_PAGE = 25;

/**
 * The states a decision can leave on the row.
 *
 * `open` is not one of them: a row the claim did not decide has no marker to be pending.
 * `won` re-runs the win arm and the other two the lost arm, which is exactly the mapping
 * the handler uses to build them (`won`, `lost`, `closed_other`).
 */
export const DISPUTE_DECIDED_STATES = ["won", "lost", "closed_other"];

/** The rows a run may act on: decided, past the grace window, marker still pending. */
export const disputeWritesSweepWhere = (decidedBefore: Date) => ({
  state: { in: DISPUTE_DECIDED_STATES },
  ...disputeDecisionPendingWhere(),
  decidedAt: { lte: decidedBefore },
});

/** The rows deliberately left alone this run, counted so the run can say it skipped them. */
export const disputeWritesInGraceWhere = (decidedAfter: Date) => ({
  state: { in: DISPUTE_DECIDED_STATES },
  ...disputeDecisionPendingWhere(),
  decidedAt: { gt: decidedAfter },
});

/**
 * The rows the null filter cannot select and nothing else would mention.
 *
 * A row decided before `ordersWrittenAt` existed carries no marker at all, and that is
 * indistinguishable from a row whose writes finished - there is no backfill and no event
 * to replay, so the honest answer is "nobody knows". They are counted on every run so that
 * a repair that silently skipped them cannot read as a repair that found nothing: the
 * number is the size of the blind spot, and it stays the same until the column is backfilled
 * by a decision of its own.
 */
export const disputeWritesLegacyWhere = () => ({
  state: { in: DISPUTE_DECIDED_STATES },
  ...disputeDecisionAbsentWhere(),
});

export type DisputeWritesSweepResult = {
  /** Rows on this run's page: decided, past grace, marker pending. */
  looked: number;
  /** Rows this run applied the writes for and marked. */
  completed: number;
  /** Rows somebody else finished between this run's read and its marker write. */
  alreadyMarked: number;
  /** Rows this run could not complete, left pending for the next run. */
  queued: number;
  /** Pending rows inside the grace window. Null when the count could not be read. */
  inGrace: number | null;
  /** Decided rows with no marker at all. Null when the count could not be read. */
  legacy: number | null;
  /** The names of the counts above that could not be read, for the record. */
  unknown: string[];
};

type PendingRow = {
  orderId: string;
  disputeId: string;
  paymentIntentId: string | null;
  state: string;
};

/**
 * Read one count, and treat a failure as "not known" rather than as zero.
 *
 * A count that failed is not a count of nothing: the run must still complete the rows it
 * can, so the failure is logged and carried as null, and the sentence the run records says
 * "unknown" for it. Zero would be the "nothing to see" reading of a database that refused
 * the question.
 */
const countOrNull = async (
  name: string,
  read: () => Promise<number>
): Promise<{ value: number | null; failed: boolean }> => {
  try {
    return { value: await read(), failed: false };
  } catch (error: any) {
    logger.error(
      `[dispute-writes-sweep] could not count the ${name} rows, so this run records that number as unknown: ${String(error?.message ?? error)}`
    );
    return { value: null, failed: true };
  }
};

/**
 * Apply the writes a crashed decision never applied, and say what happened.
 *
 * Every payment is handled on its own: a write that throws for one leaves its rows pending
 * and does not stop the others on the page. That is the whole point of a repair - the rows
 * it can fix are worth more than the tidiness of failing the run.
 */
export const sweepDisputeOrderWrites = async (
  options: { now?: Date; page?: number } = {}
): Promise<DisputeWritesSweepResult> => {
  const now = options.now ?? new Date();
  const page = options.page ?? DISPUTE_WRITES_SWEEP_PAGE;
  const decidedBefore = new Date(now.getTime() - DISPUTE_WRITES_SWEEP_GRACE_MS);

  const inGrace = await countOrNull("in grace", () =>
    prisma.chargeback_disputes.count({ where: disputeWritesInGraceWhere(decidedBefore) })
  );
  const legacy = await countOrNull("legacy", () =>
    prisma.chargeback_disputes.count({ where: disputeWritesLegacyWhere() })
  );

  const pending = (await prisma.chargeback_disputes.findMany({
    where: disputeWritesSweepWhere(decidedBefore),
    select: { orderId: true, disputeId: true, paymentIntentId: true, state: true },
    orderBy: { decidedAt: "asc" },
    take: page,
  })) as PendingRow[];

  // One payment is one set of writes: the stamp and the refund state are written by the
  // payment, and a payment can carry several orders. Keyed by both the dispute and the
  // payment, because the same dispute id on two payments is two decisions.
  const groups = new Map<string, { disputeId: string; intentId: string; state: string; orderIds: string[] }>();
  for (const row of pending) {
    if (!row.paymentIntentId) continue;
    const key = `${row.disputeId}\u0000${row.paymentIntentId}`;
    const group = groups.get(key) ?? {
      disputeId: row.disputeId,
      intentId: row.paymentIntentId,
      state: row.state,
      orderIds: [],
    };
    group.orderIds.push(row.orderId);
    groups.set(key, group);
  }

  let completed = 0;
  let alreadyMarked = 0;
  let queued = 0;

  for (const group of groups.values()) {
    try {
      // Read now, not at the claim: this is what the orders look like after the crash,
      // and the handler's own write is decided from the same read.
      const orders = (await prisma.orders.findMany({
        where: { paymentIntentId: group.intentId, isDeleted: false },
        select: {
          id: true,
          total: true,
          refundStatus: true,
          shop: { select: { sellerId: true } },
        },
      })) as Array<{
        id: string;
        total?: number | null;
        refundStatus?: string | null;
        shop?: { sellerId?: string | null } | null;
      }>;

      await applyClosedDisputeWrites({
        intentId: group.intentId,
        dispute: { id: group.disputeId },
        // The row's own state is the decision: `won` clears, everything else stamps.
        decision: group.state === "won" ? "won" : "lost",
        now,
        disputedOrders: orders,
      });

      const marked = await markDisputeOrdersWritten({
        disputeId: group.disputeId,
        orderIds: group.orderIds,
        now,
      });
      completed += marked.marked;
      alreadyMarked += group.orderIds.length - marked.marked;
      logger.warning(
        `[dispute-writes-sweep] dispute ${group.disputeId} on payment ${group.intentId} was decided and its order writes had not landed: ${group.orderIds.length} row(s) repaired, ${marked.marked} marked as written. The decision was applied to ${orders.length} order(s) of the payment.`
      );
    } catch (error: any) {
      // Left pending on purpose: the marker is still null, so the next run finds it at the
      // head of the page and tries again. Nothing is recorded as done that is not done.
      queued += group.orderIds.length;
      logger.error(
        `[dispute-writes-sweep] dispute ${group.disputeId} on payment ${group.intentId} is decided and its order writes could not be applied, so the row stays pending for the next run: ${String(error?.message ?? error)}. Orders: ${group.orderIds.join(", ")}.`
      );
    }
  }

  return {
    looked: pending.length,
    completed,
    alreadyMarked,
    queued,
    inGrace: inGrace.value,
    legacy: legacy.value,
    unknown: [
      ...(inGrace.failed ? ["inGrace"] : []),
      ...(legacy.failed ? ["legacy"] : []),
    ],
  };
};

/**
 * What a run did, in one sentence and one record.
 *
 * Both come from here because they are one claim: the log line a person reads at the time
 * and the run record the dashboard keeps are the same counts, and a second sentence built
 * beside this one is how the two drift until a run says it repaired four rows in the log
 * and none in the record. A count that could not be read is written "unknown" rather than
 * dropped or shown as zero.
 */
export const describeDisputeSweep = (
  result: DisputeWritesSweepResult
): { sentence: string; details: Record<string, unknown> } => {
  const say = (value: number | null) => (value === null ? "unknown" : String(value));
  const sentence =
    `decided dispute writes: ${result.looked} row(s) past the grace window, ` +
    `${result.completed} completed, ${result.alreadyMarked} already marked when this run went to complete them, ` +
    `${result.queued} left for the next run, ${say(result.inGrace)} in grace, ` +
    `${say(result.legacy)} legacy (decided before the marker existed)`;
  return {
    sentence,
    details: {
      looked: result.looked,
      completed: result.completed,
      alreadyMarked: result.alreadyMarked,
      queued: result.queued,
      inGrace: result.inGrace,
      legacy: result.legacy,
      unknown: result.unknown,
    },
  };
};

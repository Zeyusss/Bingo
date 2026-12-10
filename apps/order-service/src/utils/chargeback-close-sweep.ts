// The dispute close that was decided and never written.
//
// Row 1523's claim commits the decision on the dispute row before the order writes that
// decision gates, and the handler has two answers to a failure in that window: its catch puts
// "dispute-closed-writes-failed" on the reconciliation queue, and Stripe's retry re-runs the
// arm. A process that dies in the window runs neither. No catch, nothing on the queue, and if
// the retry never comes the row stays decided over orders nobody touched: a loss that never
// stamped its order and never blocked shipping, a win that never unblocked it and never
// credited the seller's wallet back.
//
// This sweep completes those writes rather than reporting them. The row carries what is
// needed - the state it decided, the amount, the payment - and the repair calls the handler's
// own writes (utils/chargeback-order-writes.ts), so the repair and the request path cannot
// disagree about what a close does to the money. It never decides anything: the decision it
// finishes is the one already on the row.
//
// It also does not queue what it completes. The point of completing the writes is that nobody
// has to read anything; a row it cannot finish is the only one that goes on the queue, and
// that row is left unmarked so the next run tries again.
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { recordReconciliation, settleReconciliation } from "./reconciliation-queue";
import { writeDisputeToOrders } from "./chargeback-order-writes";

const logger = createLogger("order-service");

/** The states a closed event decides. "open" is not one of them: nothing was decided. */
export const DECIDED_DISPUTE_STATES = ["won", "lost", "closed_other"] as const;

/** Rows per run. A pass that finds more than this leaves the rest to the next one. */
export const DISPUTE_SWEEP_BATCH = 25;

/**
 * How long a decided row is left alone. The handler writes the marker at the end of its own
 * request, and a request that is still running is not a crash: ten minutes is longer than any
 * webhook this service has answered, and the writes are idempotent if this is ever wrong.
 */
export const DISPUTE_SWEEP_GRACE_MS = 10 * 60 * 1000;

/** The queue kind a row is filed under when its writes cannot be completed. */
export const DISPUTE_SWEEP_QUEUE_KIND = "dispute-close-writes-incomplete";

export type DisputeSweepRow = {
  orderId: string;
  disputeId: string;
  paymentIntentId: string | null;
  state: string;
  providerAmountMinor: number | null;
};

export type DisputeSweepResult = {
  completed: Array<{ orderId: string; disputeId: string; blocked: number }>;
  queued: Array<{ orderId: string; disputeId: string; reason: string }>;
  skipped: Array<{ orderId: string; disputeId: string; reason: string }>;
  /**
   * Decided rows the grace window held back: a request that may still be running, so not a
   * crash yet. Counted, because "nothing to do" and "everything was too new to touch" are
   * different mornings for whoever reads the line.
   */
  inGrace: number | null;
  /**
   * Decided rows that carry the marker absent rather than null - every row decided before this
   * column existed. The sweep cannot select them and must not, so the count is the only way a
   * reader learns they were skipped on purpose rather than not seen. Null when the count could
   * not be read, which is not zero.
   */
  legacy: number | null;
  /** The batch came back full: rows exist that this run did not reach. */
  more: boolean;
  /**
   * Set when the run could not look at all. A run that could not look is not a run that found
   * nothing, and the schedule records it as a failure rather than a quiet success.
   */
  problem: string | null;
};

/**
 * What a run did, in one line, for the log and the run record alike - so the two cannot say
 * different things. "unknown" is the word for a count that could not be read: it is the only
 * thing that separates a sweep with nothing to do from a sweep that could not see.
 */
export const describeDisputeSweep = (result: DisputeSweepResult): string =>
  `completed ${result.completed.length}, queued ${result.queued.length}, ` +
  `already marked ${result.skipped.length}, in grace ${result.inGrace ?? "unknown"}, ` +
  `legacy ${result.legacy ?? "unknown"}${result.more ? ", batch full" : ""}`;

/** Stable, so a row that fails every run holds one queue record rather than a new one a run. */
export const disputeSweepEventId = (row: { disputeId: string; orderId: string }) =>
  `dispute-close-sweep:${row.disputeId}:${row.orderId}`;

export const completeDecidedDisputeWrites = async (
  input: {
    db?: any;
    now?: Date;
    limit?: number;
    graceMs?: number;
    /** The handler's own writes, injectable so a spec can answer per payment. */
    writes?: typeof writeDisputeToOrders;
    queue?: typeof recordReconciliation;
    settle?: typeof settleReconciliation;
    log?: any;
  } = {},
): Promise<DisputeSweepResult> => {
  const db = input.db ?? prisma;
  const now = input.now ?? new Date();
  const limit = input.limit ?? DISPUTE_SWEEP_BATCH;
  const graceMs = input.graceMs ?? DISPUTE_SWEEP_GRACE_MS;
  const writes = input.writes ?? writeDisputeToOrders;
  const queue = input.queue ?? recordReconciliation;
  const settle = input.settle ?? settleReconciliation;
  const log = input.log ?? logger;

  let rows: DisputeSweepRow[];
  try {
    rows = await db.chargeback_disputes.findMany({
      where: {
        state: { in: [...DECIDED_DISPUTE_STATES] },
        // Explicitly null, which the claim is the only writer of. A row decided before this
        // column existed carries it absent, and Prisma on Mongo does not match an absent field
        // with a null filter - so the sweep needs no deploy instant to tell a crash from
        // history, and it cannot restamp history by mistake.
        ordersWrittenAt: null,
        decidedAt: { lt: new Date(now.getTime() - graceMs) },
      },
      orderBy: [{ decidedAt: "asc" }, { orderId: "asc" }],
      take: limit,
      select: {
        orderId: true,
        disputeId: true,
        paymentIntentId: true,
        state: true,
        providerAmountMinor: true,
      },
    });
  } catch (error: any) {
    const problem = `the decided rows could not be read (${error?.message ?? error})`;
    log.error(`[dispute-close-sweep] ${problem}`);
    // Nulls, not zeros: this run knows nothing about how many rows it did not see.
    return { completed: [], queued: [], skipped: [], inGrace: null, legacy: null, more: false, problem };
  }

  const result: DisputeSweepResult = {
    completed: [],
    queued: [],
    skipped: [],
    inGrace: null,
    legacy: null,
    more: (rows?.length ?? 0) >= limit,
    problem: null,
  };

  // What the run did not touch, counted rather than assumed. Each count stands on its own: a
  // count that fails leaves its number null and says so, and the rows this run can complete are
  // still completed. It is the difference between "no decided row is waiting" and "no decided
  // row was visible", which is the whole reason this line exists.
  const countOrNull = async (what: string, where: any): Promise<number | null> => {
    try {
      const counted = await db.chargeback_disputes.count({ where });
      return typeof counted === "number" ? counted : 0;
    } catch (error: any) {
      log.error(`[dispute-close-sweep] ${what} could not be counted (${error?.message ?? error})`);
      return null;
    }
  };

  const graceCutoff = new Date(now.getTime() - graceMs);
  result.inGrace = await countOrNull("the rows inside the grace window", {
    state: { in: [...DECIDED_DISPUTE_STATES] },
    ordersWrittenAt: null,
    decidedAt: { gte: graceCutoff },
  });
  result.legacy = await countOrNull("the rows decided before the marker column existed", {
    state: { in: [...DECIDED_DISPUTE_STATES] },
    // Absent, which a null filter does not match. isSet is how a document that never carried
    // the field is asked for, and it is the only filter here that can see history.
    ordersWrittenAt: { isSet: false },
  });

  // One unit of work per dispute on a payment, because that is the unit the handler writes
  // in: the stamp and the refund state are matched by payment intent, and the ledger sync
  // runs per order of that payment. Two unfinished rows of one payment are one pass.
  const units = new Map<string, DisputeSweepRow[]>();
  for (const row of rows ?? []) {
    if (!row?.orderId || !row?.disputeId) continue;
    if (!row.paymentIntentId) {
      // Nothing can be completed without the payment, and the claim cannot have written a row
      // without one. This is a document something else wrote, and it is a person's to settle.
      result.queued.push({ orderId: row.orderId, disputeId: row.disputeId, reason: "no_payment_intent" });
      await queue({
        eventId: disputeSweepEventId(row),
        intentId: null,
        kind: DISPUTE_SWEEP_QUEUE_KIND,
        amountMinor: row.providerAmountMinor,
        orderIds: [row.orderId],
      });
      continue;
    }
    const key = `${row.disputeId}:${row.paymentIntentId}`;
    units.set(key, [...(units.get(key) ?? []), row]);
  }

  for (const unit of units.values()) {
    const { disputeId, state } = unit[0];
    // Every row in a unit got here through the null check above.
    const paymentIntentId = String(unit[0].paymentIntentId);
    try {
      const orders = await db.orders.findMany({
        // The handler's own read, narrowed to what these writes touch.
        where: { paymentIntentId, isDeleted: false },
        select: { id: true, refundStatus: true, shop: { select: { sellerId: true } } },
      });
      if (!orders?.length) {
        // The payment has no live order to write. Nothing here can fix that, and a person
        // should see it: it is queued, and only it.
        for (const row of unit) {
          result.queued.push({ orderId: row.orderId, disputeId, reason: "no_orders_on_the_payment" });
          await queue({
            eventId: disputeSweepEventId(row),
            intentId: paymentIntentId,
            kind: DISPUTE_SWEEP_QUEUE_KIND,
            amountMinor: row.providerAmountMinor,
            orderIds: [row.orderId],
          });
        }
        continue;
      }

      const written = await writes({
        db,
        intentId: paymentIntentId,
        disputeId,
        disputeState: state,
        // The state the row decided is what the ledger's two loops read, so it is the whole
        // answer to "was this a win": a row saying "won" is one whose money came back.
        won: state === "won",
        now,
        disputedOrders: orders,
        // The row exists and is decided. Writing it here would put the decision back after
        // the writes it decided, which is the shape row 1523 removed.
        writeDisputeRow: false,
        providerAmountMinor: unit[0].providerAmountMinor,
        logger: log,
      });

      // The rows this pass decided to finish, not every order of the payment: a row whose
      // order was deleted has nothing of its own to write, and the writes for the payment
      // have landed either way.
      const marked = await db.chargeback_disputes.updateMany({
        where: {
          disputeId,
          orderId: { in: unit.map((row) => row.orderId) },
          state,
          ordersWrittenAt: null,
        },
        data: { ordersWrittenAt: now },
      });
      for (const row of unit) {
        if ((marked?.count ?? 0) === 0) {
          // Nothing was left to mark, so another run finished it between the read and here.
          result.skipped.push({ orderId: row.orderId, disputeId, reason: "already marked" });
          continue;
        }
        result.completed.push({ orderId: row.orderId, disputeId, blocked: written.blocked });
        // A row that failed an earlier run has a record on the queue; this is the run that
        // made it untrue, so the record goes.
        await settle(disputeSweepEventId(row));
      }
    } catch (error: any) {
      const reason = `${state} writes failed (${error?.message ?? error})`;
      log.error(`[dispute-close-sweep] dispute ${disputeId} on payment ${paymentIntentId}: ${reason}`);
      for (const row of unit) {
        result.queued.push({ orderId: row.orderId, disputeId, reason });
        // The marker is left null on purpose: the next run tries again. The queue entry is
        // the notice, the retry is the repair, and a person is only asked to look at a row
        // this cannot finish on its own.
        await queue({
          eventId: disputeSweepEventId(row),
          intentId: paymentIntentId,
          kind: DISPUTE_SWEEP_QUEUE_KIND,
          amountMinor: row.providerAmountMinor,
          orderIds: [row.orderId],
        });
      }
    }
  }

  // One line every run, including the runs that found nothing. A healthy zero and a zero this
  // run could not see are different lines: the counts say which is which, and a count that
  // failed reads "unknown" rather than 0.
  log.info(`[dispute-close-sweep] ${describeDisputeSweep(result)}`);

  return result;
};

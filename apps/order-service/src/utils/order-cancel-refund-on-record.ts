// Whether money has already gone back on this order, read from the row and from its log.
//
// The cancel route refuses a row whose `refundStatus` is set (cancel-refusal.ts), because the
// claim would set that column to "pending" over a decision that already owns the money. That
// guard reads a column, and a partial refund leaves the column empty: part of the payment went
// back and the rest of the order still stands, so there is no status to set. Live, on a clone of
// ORD-1205's row (500.00 EGP, `refundedMinor: 15000`, `refundSettledMinor: 15000`, no status),
// the page offered Cancel Order and the route answered 200 - recording a hand payout for the
// remainder and asking the provider for the order's whole total. And on fixture ORD-9301981
// (80.00 EGP, one amountless `refund_settled` event, columns empty) the cancel wrote
// `refundStatus: "manual"` with the whole 80.00 owed by hand on money the log already said had
// partly come back.
//
// So the question this asks is "has money come back on this order", of the two places that can
// answer it: the settled marker, and the fold of the order's own log. The claim prices the
// refund it queues as the order total less the committed figure, and the provider request asks
// for the order total - neither of which can be trusted on an order that has already returned
// part of the payment, and on the amountless row the part cannot be priced at all. A person can
// read the payment at the provider, which is the answer `caseHandRefundPrice` gives the same
// shape on a case row (`unprovable`), so the cancel is refused here and the buyer is told why.
//
// Where it is asked: the buyer's route and the admin's, which share `cancelOrder`. The only
// other caller of the claim is the expiry decision (order-expiry-decision.ts:838), and neither
// of its cancel landings prices a remainder: an unpaid order (`pending_payment`, `abandoned`)
// gets no refund columns from the claim at all, and a Paid one is only cancelled there when the
// decision has already established the money came back in full (`refundKindOf(order) ===
// "refunded_in_full"`, :465-477), which records the order's whole total rather than a remainder.
// So the guard sits on the door that can reach the shape, and the buyer's page asks the same
// predicate of the same two facts, so the button and the door cannot disagree.
import {
  deriveOrderState,
  deriveOrderStateFromProjection,
  projectionIsCurrent,
  readOrderStateProjection,
} from "@packages/utils/order-state";
import { outstandingRefundMinor, refundOnRecordRefusesCancel } from "@packages/utils/cancel-refusal";
import { orderTotalMinor } from "./order-refund-record";
import { storedHeadlineEvent } from "./order-headline";
import { readOrderLog, type OrderLogRowsClient } from "./order-log-rows";

/**
 * What the buyer or the operator is told when money has already gone back on the order.
 *
 * It names the fact that decides the answer - a refund is on the order, so this door cannot take
 * it - and the way forward, without promising a message or a date this path does not send.
 */
export const CANCEL_REFUSED_BY_REFUND_ON_RECORD =
  "This order already has a refund on it, so it cannot be cancelled here. Contact us and our team will finish it for you.";

/**
 * The refusal, or null, and the figure a refund request may ask the provider to move.
 *
 * Both come from one read of the row and its log, because they are one question asked twice: who
 * may cancel here, and how much is left to send. A caller that priced its own request from the
 * total would ask for money the buyer already has back on the row this guard now allows.
 */
export type RefundOnRecordAnswer = { message: string | null; outstandingMinor: number };

/**
 * The log this question needs. Structural rather than the Prisma type, so a spec can hand over
 * a fake and the route's own client fits without a cast.
 */
type Readable = {
  order_events: { findMany: (args: any) => Promise<any[]> };
};

/**
 * The money state the order's own log folds to, or null when there is no log to read.
 *
 * The row's snapshot is used when it can prove it folded this log - the same rule every screen
 * uses (`projectionIsCurrent`) - and the events are folded otherwise. Both readings are the one
 * fold in order-state.ts, so a snapshot and a log cannot answer this differently.
 */
export const logMoneyState = async (
  client: Readable,
  order: {
    id: string;
    stateProjection?: unknown;
    stateVersion?: number | null;
    /** The row's own refund figure, so a row whose log never spoke is not read as 0. */
    refundedMinor?: number | null;
  },
): Promise<string | null> => {
  const snapshot = readOrderStateProjection(order.stateProjection);
  if (snapshot && projectionIsCurrent(snapshot, order.stateVersion)) {
    return deriveOrderStateFromProjection(snapshot).moneyState ?? null;
  }
  // Both id types (see order-log-rows.ts): this fold decides the refund state a cancelled
  // order reports, and half a log reports the state it had before the refund.
  const events = await readOrderLog(client as unknown as OrderLogRowsClient, order.id);
  return deriveOrderState(events.map(storedHeadlineEvent), order.refundedMinor ?? null)?.moneyState ?? null;
};

/**
 * The refusal, or null when nothing has gone back on this order.
 *
 * The row's settled figure and the log are both read, because either alone misses a shape that
 * exists: a settlement that recorded its amount leaves the marker and no status, and a
 * settlement older than `amountMinor` leaves the log and no marker.
 */
export const refundOnRecordRefusal = async (
  client: Readable,
  order: {
    id: string;
    refundSettledMinor?: number | null;
    stateProjection?: unknown;
    stateVersion?: number | null;
    /** The order's total as the row stores it, converted here to the unit the cap uses. */
    total?: number | null;
    refundedMinor?: number | null;
    /** What the bank returned directly on a lost chargeback, read off the same row as the rest. */
    chargebackLostMinor?: number | null;
  },
): Promise<RefundOnRecordAnswer> => {
  const moneyState = await logMoneyState(client, order);
  const figures = {
    // Normalised here rather than defaulted inside `outstandingRefundMinor` (row 4390): the function
    // takes a settled figure it can name, and this caller's own input is optional.
    refundSettledMinor: order.refundSettledMinor ?? null,
    moneyState,
    // The two figures the claim prices its remainder from (order-cancel.ts:294), read off the
    // same row the claim will read: the question is whether that remainder is zero, not whether
    // money ever came back.
    totalMinor: orderTotalMinor(order.total),
    refundedMinor: order.refundedMinor,
    // Normalised here for the reason the settled figure is: the function will not guess, and this
    // caller's input is optional because most callers' rows carry no loss at all.
    chargebackLostMinor: order.chargebackLostMinor ?? null,
  };
  return {
    message: refundOnRecordRefusesCancel(figures) ? CANCEL_REFUSED_BY_REFUND_ON_RECORD : null,
    // What a request may ask for: the total less the money that actually went back, which is a
    // different figure from the cap above whenever part of the commitment has not settled.
    outstandingMinor: outstandingRefundMinor(figures),
  };
};

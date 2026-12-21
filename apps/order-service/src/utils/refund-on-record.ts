// Whether an order's own record shows its money already dealt with.
//
// Three paths refund a whole payment intent because of a payment event, not a person: a
// success on a replaced session, a success after the seller was blocked, and a payment taken
// for an order that cannot complete (shared.ts). They act on orders still in pending_payment
// or abandoned, and a refunding case decision does not move the order's status: it writes
// refundStatus (and the amounts) on the order and leaves it where it was. So an order of the
// session can already carry a decided refund while the event still reaches it, and a refund
// of the whole intent then pays the buyer a second time (row 583).
//
// One answer, read by those three paths and by the expiry decision (order-expiry-decision),
// so the two cannot disagree about what "a refund on the record" is.

import { REFUND_DECIDED_STATES } from "@packages/utils/order-status";
import { stateOf } from "@packages/utils/refund-in-flight";

export type RefundRecordFacts = {
  refundStatus?: string | null;
  refundedMinor?: number | null;
  refundOwedMinor?: number | null;
};

/**
 * Whether the order's record shows a refund at all, in any of the three shapes a refund takes.
 *
 * `refundOwedMinor` is here because an amount owed back is an order money was taken on and given
 * back, whatever the status column has caught up to yet. A predicate that read only `refundedMinor`
 * and `refundStatus` would let a person record "nothing was taken" on an order that still says an
 * amount is owed, which is the sentence the refund queue's own display reads.
 */
export const hasRefundOnRecord = (order: RefundRecordFacts): boolean => {
  // Through the one normaliser, so a padded status is not a row that carries no refund at all.
  const status = stateOf(order.refundStatus);
  return (
    (status !== "" && REFUND_DECIDED_STATES.includes(status)) ||
    Number(order.refundedMinor ?? 0) > 0 ||
    Number(order.refundOwedMinor ?? 0) > 0
  );
};

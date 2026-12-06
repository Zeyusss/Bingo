// Whether the money on a stamped order has already gone back.
//
// The clear route completes the order it clears, and completing an order whose
// payment was refunded delivers it for money the buyer has had returned. Nothing
// stopped that: a hand refund in the payment provider writes no status on the
// order, and the clear's guard is on the order's status and the stamp, so the
// claim still matched.
//
// Two sources, because either can be the only one that knows: the order's own
// record (a case decision or a refund webhook writes refundedMinor and
// refundStatus), and the provider, asked directly for the charge's refunds. The
// provider answer is "unknown" when it cannot be asked, and an unknown is not a
// refusal - the caller has the order's own record to go on.
import type { RefundProviderState } from "./processRefund";

// Every state that means money is going back or has gone back: "pending" is a
// refund the job is retrying, "manual" and "manual_pending" are refunds the
// provider would not send, and "refunded" is done.
const REFUND_STATES = ["pending", "manual", "manual_pending", "refunded"];

/**
 * The sentence to refuse a completion with, or null when the money is untouched.
 */
export const refundAlreadyReturned = (
  order: { refundStatus?: string | null; refundedMinor?: number | null },
  providerState: RefundProviderState,
): string | null => {
  if (Number(order.refundedMinor ?? 0) > 0) {
    return "A refund is already recorded on this order, so completing it would deliver an order the buyer has been paid back for.";
  }
  if (order.refundStatus && REFUND_STATES.includes(order.refundStatus)) {
    return `This order's money is already in the refund path (${order.refundStatus}), so completing it would deliver an order that is being paid back.`;
  }
  if (providerState === "succeeded") {
    return "The payment provider shows a refund on this payment, so completing the order would deliver it for money the buyer has had back.";
  }
  if (providerState === "inflight") {
    return "A refund on this payment is in flight at the provider, so completing the order would race the money back to the buyer.";
  }
  return null;
};

// What a buyer is told when their card payment did not go through and the order
// is still waiting for it.
//
// The webhook records Stripe's reason and a count on the order
// (`payment_intent.payment_failed` writes `lastPaymentError` and increments
// `paymentFailureCount`), and nothing in the app read either of them: a buyer
// whose attempt failed out of band saw an order that sat there with no
// explanation. A decline the buyer watched happen is rendered by Stripe inline
// on the payment step, so the case this covers is the one they never saw
// resolve.

type DeclinedOrder = {
  status?: string | null;
  lastPaymentError?: string | null;
  paymentFailureCount?: number | null;
};

// The webhook stores "<code>: <message>", or just "<code>" when Stripe sent no
// message. The code is Stripe's vocabulary, not the buyer's, so only the message
// is shown when there is one: "card_declined: Your card was declined." reads
// better as "Your card was declined."
export const declineReason = (raw?: string | null): string | null => {
  const value = (raw ?? "").trim();
  if (!value) return null;
  const separator = value.indexOf(": ");
  const message = separator === -1 ? "" : value.slice(separator + 2).trim();
  const reason = message || value.replace(/_/g, " ");
  if (!reason) return null;
  return reason.endsWith(".") ? reason : `${reason}.`;
};

export type PaymentDecline = { reason: string; line: string } | null;

/**
 * The line to show on the buyer's order, or null when there is nothing to say.
 *
 * Only an order still waiting for payment carries it: once the payment lands the
 * order is Paid and a decline from an earlier attempt is history the buyer does
 * not need. An order the sweep has abandoned reads "abandoned", so this stops
 * on its own when the hold runs out.
 */
export const paymentDeclineOf = (order: DeclinedOrder): PaymentDecline => {
  if (order.status !== "pending_payment") return null;
  const attempts = Number(order.paymentFailureCount ?? 0);
  if (!attempts) return null;
  const reason = declineReason(order.lastPaymentError);
  if (!reason) return null;
  const line =
    attempts > 1
      ? `Your card payment did not go through ${attempts} times. ${reason}`
      : `Your card payment did not go through. ${reason}`;
  return { reason, line };
};

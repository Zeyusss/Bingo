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
// The webhook writes this literal when Stripe sent no last_payment_error. It is
// a placeholder, not a reason, so it gets the sentence that says so rather than
// a fragment ("no reason given.") in the middle of another sentence.
const NO_REASON_GIVEN = /^no reason given\.?$/i;

export const isNoReasonGiven = (raw?: string | null): boolean =>
  NO_REASON_GIVEN.test((raw ?? "").trim());

export const declineReason = (raw?: string | null): string | null => {
  const value = (raw ?? "").trim();
  if (!value || isNoReasonGiven(value)) return null;
  const separator = value.indexOf(": ");
  const message = separator === -1 ? "" : value.slice(separator + 2).trim();
  const reason = message || value.replace(/_/g, " ");
  if (!reason) return null;
  // A code turned into words starts a sentence, so it gets a capital: the
  // lowercase form read as a fragment mid-sentence. Stripe's own message is
  // left exactly as it wrote it.
  const sentence = message ? reason : `${reason.charAt(0).toUpperCase()}${reason.slice(1)}`;
  return sentence.endsWith(".") ? sentence : `${sentence}.`;
};

export type PaymentDecline = { reason: string | null; line: string } | null;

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
  // Nothing recorded at all is not the same as an attempt with no reason: the
  // first is an order we cannot explain, the second is Stripe saying the bank
  // gave none. Only the second gets a line.
  if (!reason && !isNoReasonGiven(order.lastPaymentError)) return null;
  const times = attempts > 1 ? ` ${attempts} times` : "";
  const line = reason
    ? `Your card payment did not go through${times}. ${reason}`
    : `Your card payment did not go through${times}, and no reason was given.`;
  return { reason, line };
};

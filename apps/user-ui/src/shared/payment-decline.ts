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
  // Row 1184. What the order endpoint says instead of the reconciliation stamp: a person is
  // deciding about this order, so nothing automatic will close it. A boolean, because the
  // stamp's name, its timestamp and its reason are operator vocabulary the buyer's payload
  // does not carry.
  underReview?: boolean | null;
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
  // Stripe writes its own message and some of them end in "!" or "?"; appending
  // a full stop to those shipped "!." to the buyer.
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
};

export type PaymentDecline = {
  reason: string | null;
  line: string;
  /**
   * Whether the page may still say the order closes on its own if the buyer does not pay.
   *
   * It may not when the order is under review: a case kept the decision and the order is a
   * person's to finish, so nothing automatic will close it. The decline itself is still true
   * and is still shown; only the promise about what happens next is dropped, because it is
   * false on exactly the rows this field marks. It keys off the flag and not off the status,
   * which stays pending_payment on these rows - that is why the promise was true before and
   * is false now.
   */
  closesOnItsOwn: boolean;
} | null;

/**
 * The line to show on the buyer's order, or null when there is nothing to say.
 *
 * Only an order still waiting for payment carries it: once the payment lands the
 * order is Paid and a decline from an earlier attempt is history the buyer does
 * not need. An order the sweep has abandoned reads "abandoned", so this stops
 * on its own when the hold runs out.
 */
// A number in this sentence reads like a machine counting, so it is spelled:
// "did not go through twice", not "did not go through 2 times". Past ten the
// count stops being worth spelling, and nobody has tried that many times.
const NUMBER_WORDS: Record<number, string> = {
  2: "twice",
  3: "three",
  4: "four",
  5: "five",
  6: "six",
  7: "seven",
  8: "eight",
  9: "nine",
  10: "ten",
};

const timesPhrase = (attempts: number): string => {
  if (attempts < 2) return "";
  if (attempts === 2) return " twice";
  return ` ${NUMBER_WORDS[attempts] ?? String(attempts)} times`;
};

export const paymentDeclineOf = (order: DeclinedOrder): PaymentDecline => {
  if (order.status !== "pending_payment") return null;
  const attempts = Number(order.paymentFailureCount ?? 0);
  if (!attempts) return null;
  // A failed attempt is what earns the line, not the reason for it. A buyer who
  // tried to pay and failed has to be told even when Stripe recorded no reason;
  // the reason is the bonus, not the condition for being told.
  const reason = declineReason(order.lastPaymentError);
  const times = timesPhrase(attempts);
  const line = reason
    ? `Your card payment did not go through${times}. ${reason}`
    : `Your card payment did not go through${times}, and no reason was given.`;
  return { reason, line, closesOnItsOwn: !order.underReview };
};

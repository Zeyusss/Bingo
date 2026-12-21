/**
 * The operator's sentences for a refund, kept apart from the buyer's.
 *
 * `refund-copy.ts` is what a buyer is told, and its sentences are addressed to them ("we will
 * arrange the refund with you", "checking your refund"). An admin screen that prints one of those
 * under its own pill addresses the operator as the buyer, which is why this module exists rather
 * than a second import of the buyer's lines.
 *
 * The first reader is the admin orders list, which prints one pill per row and had nothing under
 * it: a row whose refund the provider refused read exactly like a row where no refund was ever
 * attempted, on the screen of the person who has to act on it. The word above the line is the
 * refund reader's answer for the `manual` status a refusal writes, which is "Refund by hand" - it
 * says nobody has paid this back yet, and it does not say why. So the line is where the refusal is
 * said, and it has to say it to the operator.
 *
 * The sentence is derived from the fact and not from a state the list would have to re-fold:
 * `refundProviderRefusedAt` is the record that the provider answered and refused, written where
 * the refusal happened. A case whose automatic refund failed for another reason is a different
 * fact with its own words, and this module does not speak for it.
 *
 * Every claim here is checked against the code that writes the refusal: `processRefund` treats a
 * refused refund as a permanent answer rather than an outage, and `refund-notifications` tells the
 * admin "a person has to send it". So the sentence may say the money has not moved and that a
 * person has to pay it back; it may not say the refund will be retried, and it does not.
 */
export const PROVIDER_REFUSED_REFUND_OPERATOR_LINE =
  "The provider refused the refund, so the money has not moved. No automatic retry will send it: a person has to pay it back by hand.";

/**
 * The second line an operator reads under the payment pill, or null when there is nothing to say.
 *
 * Two facts, not one. The stamp alone is not the current state: a refusal is written with
 * `refundStatus: "manual"` and the stamp beside it, and the writers that settle a row later
 * (the provider-confirm settle and the hand settle) write the settled status without touching the
 * stamp - only the cancel writer's own `refundRecord` clears it, and only on its non-refusal arms.
 * So a refused row that was paid afterwards still carries `refundProviderRefusedAt`, and a line
 * chosen from the stamp alone would tell an operator the money has not moved over an order that
 * has been refunded.
 *
 * The fix is here rather than in the writers: the stamp is the record of something that happened,
 * and a settle that cleared it would destroy the history to correct a sentence. The sentence is
 * what is wrong, so the sentence also requires the status a refusal leaves behind. The lifecycle
 * of a field that reads as current state and is never cleared is a separate row.
 *
 * Absent, not falsy-checked loosely: a row that carries no refusal is the ordinary row and must
 * render nothing at all, because a line under every row is a column, and this is an exception.
 */
export const operatorRefundCaveatOf = (
  order: { refundProviderRefusedAt?: unknown; refundStatus?: unknown } | null | undefined,
): string | null =>
  order?.refundProviderRefusedAt && String(order?.refundStatus ?? "") === "manual"
    ? PROVIDER_REFUSED_REFUND_OPERATOR_LINE
    : null;

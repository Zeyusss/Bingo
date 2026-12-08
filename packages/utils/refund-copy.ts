// One sentence per refund state a buyer can be shown, in one place.
//
// The buyer's order page and the order list both read from here. The set is every
// state the server writes about a refund: an order carries "refunded", "pending",
// "manual", "manual_pending" and "disputed", and a case carries "failed" and
// "manual_settled" as well. The buyer module's header used to say the server
// records three states, which is how the other three ended up with no sentence at
// all: a failed refund, a hand payout and a chargeback in flight each read as a
// paid order with no refund line on it.
//
// The rules, the same ones the server's own vocabulary keeps:
// - a pending refund never says the provider has it;
// - a manual refund says the money is still owed, not only what is happening to it;
// - a chargeback is the bank's decision about the money, so its sentence never
//   promises a refund from us: the buyer's bank is taking the payment back, and a
//   line that says "you will still be refunded" over that is a promise nobody can
//   keep;
// - nothing promises a notification or a hand-over the calling path does not
//   actually perform.

/**
 * How long a card refund takes to show up, in every sentence that says it.
 *
 * It lives here rather than in the order service because this module cannot
 * import from apps: the order service imports this one, and its own messages
 * interpolate the same words. One string, one place, so the order page and the
 * order list cannot drift into two different promises about the same refund.
 */
export const REFUND_WAITING_TIME = "5 to 10 business days";

/**
 * Every refund state a buyer can be shown. "skipped" is not here: it is the job's
 * own outcome for a row another runner already took, never a state a buyer reads.
 */
export type RefundState =
  | "refunded"
  | "pending"
  | "manual"
  | "manual_pending"
  | "manual_settled"
  | "failed"
  | "disputed";

/**
 * The sentence for a state, with the refund's route folded in where it changes the
 * words. A card refund lands on a statement and a hand refund is handed over, so
 * the card sentence over cash has the buyer watching a statement for money already
 * in hand. `method` defaults to "card", which is every path where a provider took
 * the money.
 */
export const refundLineFor = (state: RefundState, method?: "card" | "cash" | null): string => {
  if (state === "refunded") {
    if (method === "cash") {
      return "It was handed back to you in cash, so there is nothing to wait for on a statement.";
    }
    return `It has been issued to your payment method. It can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`;
  }
  if (state === "pending") {
    return "We are confirming this refund with the payment provider and will tell you as soon as it is confirmed. If we cannot confirm it within a day, our team will take over.";
  }
  if (state === "manual") {
    return "It could not be refunded automatically. Our team has been told and will review it.";
  }
  if (state === "manual_pending") {
    // The case recorded the amount as owed, and the refund queue exists to pay it
    // by hand. Say the money is still owed and how it travels; do not promise a
    // date, and do not send the buyer to a statement it will never appear on.
    return "The money is still owed to you. Our team pays these back by hand rather than through your payment method, so it will not appear on a statement.";
  }
  if (state === "manual_settled") {
    return "It has been paid back by our team rather than through your payment method, so there is nothing to wait for on a statement.";
  }
  if (state === "failed") {
    return "The automatic refund did not go through. Our team has it and will settle it with you directly; nothing has come back on your payment method yet.";
  }
  // "disputed": the buyer's bank is pulling the money back. Nothing here may say a
  // refund is coming - we are not the one deciding whether this money moves, and
  // paying a hand refund on top of a clawback is the defect this line must not
  // invite.
  return "Your bank has taken this payment back through a chargeback, so there is no refund from us to wait for.";
};

/** A short label, for the order list. */
export const refundLabelFor = (state: RefundState): string => {
  if (state === "refunded") return "Refund issued";
  if (state === "pending") return "Refund pending";
  if (state === "manual_pending") return "Refund by hand";
  if (state === "manual_settled") return "Refund paid by hand";
  if (state === "failed") return "Refund failed";
  if (state === "disputed") return "Payment disputed";
  return "Refund needs review";
};

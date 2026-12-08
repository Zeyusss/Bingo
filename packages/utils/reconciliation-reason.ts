// The sentence every reconciliation stamp carries unless a caller says something
// more specific.
//
// It lives in the shared package because two places have to agree on it: the
// payment path that writes the stamp, and the queue screen, which shows a row's
// own reason only when it is not this one. Two copies of the string is how the
// screen starts printing the default on every row again, which is what it looked
// like before: eighteen of twenty rows with the same sentence under a column
// heading that promised something specific.
export const DEFAULT_RECONCILIATION_REASON =
  "Payment captured for an order whose stock is no longer held. The order was not completed and nothing automatic will touch it.";

// Row 482. The sentence a lost claim carries.
//
// A lost claim is a different fact from the one the default describes: the
// order's completion did not go through, and its units may still be held. A
// person told the stock was released is being pointed at a refund when
// completing the order may be the right answer, so the stamp and the notice say
// what actually happened instead.
export const LOST_CLAIM_RECONCILIATION_REASON =
  "Payment captured for an order whose completion did not go through. Nothing was completed and nothing was refunded; a person decides whether to complete it or refund the buyer.";

// The reason a chargeback puts on the orders of the payment it disputes.
//
// It is its own sentence, not the default, because it is what a won dispute
// reads to decide which stamps are its to take off: the handler that writes it
// also clears it, and a stamp written for another reason - an order whose stock
// was released - has to survive a dispute that has nothing to do with it. It is
// also what the queue screen shows a person, so it says what is being waited
// for rather than naming the code that wrote it.
export const DISPUTE_RECONCILIATION_REASON =
  "A chargeback was opened on this payment. This order is held, and nothing moves on it, until the bank's decision is recorded.";

/**
 * Whether a stamp is the one a chargeback wrote.
 *
 * The lost-chargeback close reads this to decide which rows are its own, and the
 * queue screen reads it to decide which action a row offers. A stamp written for
 * another reason - an order whose stock was released - is a different decision
 * with a different way out, and closing it as a chargeback loss would put a
 * bank's figure on an order no bank ever touched.
 */
export const isDisputeReconciliationReason = (reason?: string | null): boolean =>
  (reason ?? "").trim() === DISPUTE_RECONCILIATION_REASON;

/**
 * Whether a stamp is the lost-claim sentence.
 *
 * The queue screen reads this to keep a 205-character sentence out of the Order
 * cell and say it where the row's action is. A predicate rather than a second copy
 * of the sentence, because two copies is how a screen and a notice stop agreeing.
 */
export const isLostClaimReconciliationReason = (reason?: string | null): boolean =>
  (reason ?? "").trim() === LOST_CLAIM_RECONCILIATION_REASON;

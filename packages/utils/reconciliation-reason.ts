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

// Row 1184. The sentence an order carries when a case kept its money and the order did
// not complete.
//
// Every refusing arm of completeTheOrderTheCaseKept used to write a case event and
// nothing else, so the order sat in pending_payment with the money kept and no sweep,
// no queue and no person holding it: the abandonment sweep moves it on and the refund
// sweep pays the seller nothing, unless the intent reads succeeded, in which case the
// first sweep skips it for good. The stamp is what hands it to a person.
//
// It does not say the money was captured, because at the moment it is written that is
// exactly what the case could not establish - the provider may have been unreadable, or
// the payment never taken - and a sentence that claimed a capture would send an operator
// looking for money the platform may not hold. What it does say is what is true on every
// arm: nothing was completed, nothing was refunded, and a person decides.
//
// It names no second action. The queue screen's only action is Complete order, and a
// sentence that offered "complete it or cancel it" sent an operator looking for a cancel
// this route does not have. When a cancel route exists, the sentence gains it here and both
// surfaces say it; until then the omission is the decision on the record.
//
// It does not say the case kept the money either, and that is not a softening: on the two
// arms where nothing was ever taken - no payment intent, and a provider that reports the
// payment was not captured - the case kept nothing, so "the shop has this money" would send
// an operator pressing a button that answers "the payment was never taken". What is true on
// every arm is that a refund was refused, nothing was completed, nothing was refunded, and
// a person decides. The queue row's lead names the state - "The order did not complete" - and
// the sentence gives the cause and the decision, so the two sit deliberately close: the lead
// says which state the order is in, the sentence says a case decided no refund was owed and
// that a person decides what happens to it.
export const COMPLETION_REFUSED_RECONCILIATION_REASON =
  "A case decided no refund was owed, nothing was completed and nothing refunded, and a person decides what happens to it.";

/**
 * Whether a stamp was written by a completion the case could not finish.
 *
 * The clear route reads this to decide whether to ask the provider for a capture state
 * before completing, and the queue screen reads it to say the sentence where the row's
 * action is. A stamp written for another reason - stock released, a lost claim, a
 * dispute - is a different fact about money the platform already holds, and asking the
 * capture question on those rows would refuse work that is the queue's whole purpose.
 */
export const isCompletionRefusedReconciliationReason = (reason?: string | null): boolean =>
  (reason ?? "").trim() === COMPLETION_REFUSED_RECONCILIATION_REASON;

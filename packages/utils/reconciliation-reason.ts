import type { RefundState } from "./refund-copy";
import { isRefundState } from "./refund-in-flight";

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

// Row 1193. The two sentences an order carries when the abandonment sweep reached its
// checkout window and could not settle it.
//
// Two, not one, because they are two people's problems: a payment the provider says is live
// is a money question - a webhook that has not arrived - and a provider read that failed is a
// vendor question. One sentence for both sends the second to whoever owns the first.
//
// Neither says the money was captured: at the moment it is written the sweep has not
// established that, and a sentence claiming a capture would send an operator looking for money
// the platform may not hold. Both say the true thing: the order was not closed and a person
// decides what its payment did.
export const PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON =
  "The checkout window ended while the provider still reported this order's payment as open. The order was not closed and nothing automatic will touch it; a person confirms what the payment did.";

export const PROVIDER_UNREACHABLE_AT_EXPIRY_REASON =
  "The checkout window ended and the provider could not be asked what this order's payment did. The order was not closed; a person checks the payment and decides.";


// Row 1189. Which of the facts a stamp is, as a value the row carries.
//
/**
 * The sentence an order carries when a captured payment landed on it after it was cancelled.
 *
 * The webhook's paid-intent arm writes it on the orders it finds cancelled with nothing
 * completed and no refund recorded, so the fact lives on the order a buyer and a seller can
 * both read rather than only in the admin queue's Redis record. The buyer's support gates read
 * the kind to tell this state from an ordinary cancellation: their money is with the platform
 * and a person has been told to decide, which is not "nothing to claim for".
 */
export const CANCELLED_AFTER_PAYMENT_REASON =
  "A payment was captured for this order after it was cancelled. Nothing was completed and nothing was refunded; a person decides whether to refund the buyer.";

// Every reader that cares which sentence a row carries used to compare the sentence
// itself, and each of them broke silently when a sentence was edited: the capture guard
// stopped asking the provider for a capture state, the lost-chargeback close's
// compare-and-set matched nothing, a won dispute cleared nothing, and the queue printed the
// sentence in the wrong place. The sentence stays on the row as history and stays the
// fallback below, because every row stamped before this landed carries no kind; the kind is
// what a writer records in the same update, so a reader stops depending on the words.
export type ReconciliationKind =
  | "stranded_payment"
  | "lost_claim"
  | "dispute"
  | "completion_refused"
  // Row 1193: the expiry sweep's two refusals. Kinds rather than sentences, because a reader
  // that has to tell a money question from a vendor question must not compare prose.
  | "payment_unconfirmed_at_expiry"
  | "provider_unreachable_at_expiry"
  // A payment that landed on an order already cancelled, with nothing completed and no refund
  // recorded. Its own kind rather than `stranded_payment`, because the stock question that
  // sentence answers was never asked here: the checkout was closed and the money arrived late.
  | "cancelled_after_payment";

export const RECONCILIATION_KINDS: readonly ReconciliationKind[] = [
  "stranded_payment",
  "lost_claim",
  "dispute",
  "completion_refused",
  "payment_unconfirmed_at_expiry",
  "provider_unreachable_at_expiry",
  "cancelled_after_payment",
];

/** The sentence each kind was written with. Read as history, and as the fallback. */
export const RECONCILIATION_REASON_BY_KIND: Record<ReconciliationKind, string> = {
  stranded_payment: DEFAULT_RECONCILIATION_REASON,
  lost_claim: LOST_CLAIM_RECONCILIATION_REASON,
  dispute: DISPUTE_RECONCILIATION_REASON,
  completion_refused: COMPLETION_REFUSED_RECONCILIATION_REASON,
  payment_unconfirmed_at_expiry: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  provider_unreachable_at_expiry: PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
  cancelled_after_payment: CANCELLED_AFTER_PAYMENT_REASON,
};

const KIND_BY_SENTENCE = new Map<string, ReconciliationKind>(
  (Object.entries(RECONCILIATION_REASON_BY_KIND) as Array<[ReconciliationKind, string]>).map(
    ([kind, sentence]) => [sentence, kind],
  ),
);

/** The two fields a reader needs: the kind, and the sentence it was written with. */
export type ReconciliationStamp = {
  reconciliationKind?: string | null;
  reconciliationReason?: string | null;
};

/**
 * Which fact a stamp is, or null when neither field says.
 *
 * The kind decides when it is one this code knows. When it is absent - every row stamped
 * before row 1189 - the sentence decides, compared trimmed and exact, which is what the
 * readers did on their own before this existed: that is what lets the eleven readers ship
 * before the backfill has run, with behaviour unchanged. A kind this code does not know
 * falls through to the sentence too, so a typo in a writer cannot make a row unclassifiable
 * while its sentence is right.
 */
export const reconciliationKindOf = (
  stamp?: ReconciliationStamp | null,
): ReconciliationKind | null => {
  const kind = (stamp?.reconciliationKind ?? "").trim();
  if ((RECONCILIATION_KINDS as readonly string[]).includes(kind)) return kind as ReconciliationKind;
  const sentence = (stamp?.reconciliationReason ?? "").trim();
  if (!sentence) return null;
  return KIND_BY_SENTENCE.get(sentence) ?? null;
};

/**
 * The row a kind question is asked of: the stamp, and whether the stamp is still standing.
 *
 * Both fields, because the stamp is two halves. `reconciliationKind` and `reconciliationReason` are
 * left on the row when a person completes it - the clear writes `needsReconciliationAt: null` and
 * touches neither - so the kind alone answers "this is a dispute row" for a row that no queue holds
 * and nothing waits on. A reader that could answer from one half while the other contradicted it was
 * the defect row 4312 was filed on: the guard that asks both fields, `handPayoutBlockedByDispute`,
 * was the only correct one, and it is the model these predicates now follow.
 *
 * The kind is still what says WHICH fact a row was reconciled for, and `reconciliationKindOf` is how
 * a reader asks that about a closed row. What is gone is the middle question - "is this a dispute
 * row" - which had two answers depending on the reader.
 */
export type ReconciliationRow = ReconciliationStamp & {
  needsReconciliationAt?: Date | string | null;
};

/** Whether this row is waiting on a reconciliation of this kind: the stamp stands, and the kind is it. */
export const isWaitingOnReconciliation = (
  row?: ReconciliationRow | null,
  kind?: ReconciliationKind,
): boolean => Boolean(row?.needsReconciliationAt) && reconciliationKindOf(row) === kind;

export const isDisputeReconciliation = (row?: ReconciliationRow | null): boolean =>
  isWaitingOnReconciliation(row, "dispute");

export const isLostClaimReconciliation = (row?: ReconciliationRow | null): boolean =>
  isWaitingOnReconciliation(row, "lost_claim");

export const isCompletionRefusedReconciliation = (row?: ReconciliationRow | null): boolean =>
  isWaitingOnReconciliation(row, "completion_refused");

export const isStrandedPaymentReconciliation = (row?: ReconciliationRow | null): boolean =>
  isWaitingOnReconciliation(row, "stranded_payment");

/**
 * Whether a stamp says the buyer's money is with us on an order that was cancelled.
 *
 * The buyer's help-request and case gates read this to tell "cancelled, nothing to claim for"
 * from "cancelled after the card was charged, and a person owes you an answer". A dispute is
 * not this: the bank has the money, and its own sentence says so.
 */
export const isCancelledAfterPaymentReconciliation = (row?: ReconciliationRow | null): boolean =>
  isWaitingOnReconciliation(row, "cancelled_after_payment");

/** The two fields that say whether an order's refund is on its record. */
export type RefundRecordFacts = { refundStatus?: string | null; refundedMinor?: number | null };

/**
 * The refund states where the buyer's money is not waiting on a person to send it.
 *
 * The sentence these gates guard says the payment "is with us and has not been refunded", so the
 * table has to name the states where that is no longer the row's fact. It is keyed by
 * `RefundState` and not written as a list, because a list is complete only until the union grows:
 * a state added to `RefundState` and not decided here is a missing key and a compile error, which
 * is the only way a decision like this stays made. The repo already does this for the same union -
 * `refundStatesAreComplete` in refund-copy.ts - and this is the same trick one predicate over.
 *
 * Three states mean the opposite of money coming back, and they are `false` here: `manual` and
 * `manual_pending` are the arms where the provider would not send it and a person still has to
 * (order-status.ts puts both in the class of refunds the provider would not send, and refund-copy's
 * hand family names them beside `failed`), and `failed` is an attempt that moved no money and that a
 * person settles by hand. The buyer's money is with us on all three.
 *
 * The five that are `true` are the ones where it is not: `refunded` and `manual_settled` went back;
 * `pending` is held at the provider and has not settled; `unverified` is a provider that could not
 * be read, on a row the refund sweep selects on every pass, so a person is still asking; and
 * `disputed` is the bank's, where "with us" would be the wrong sentence about money that is not
 * here.
 *
 * An undecided state is not the safe direction, and the first version of this comment said it was.
 * Follow it through: `false` here means `refundRecordedOnOrder` is false, so `helpRequestRefusal`
 * returns "This order was cancelled, so there is nothing to claim for" and the message door shuts,
 * and `caseEligibility` returns `order_cancelled_money_held`, which tells the buyer the money is
 * still with us. That is this cut's own defect, one state further out - so the answer is to make the
 * decision impossible to skip, which the keyed table does.
 */
const REFUND_STATE_COMES_BACK: Record<RefundState, boolean> = {
  refunded: true,
  manual_settled: true,
  pending: true,
  unverified: true,
  disputed: true,
  manual: false,
  manual_pending: false,
  failed: false,
  // Derived, never stored: the provider was asked and refused, so the money did not come back and
  // the order carries no record of it - the same answer its `manual` row gives, which is the state
  // it is derived from.
  manual_refused: false,
};

const REFUND_NOT_WAITING_ON_A_PERSON: readonly RefundState[] = (
  Object.keys(REFUND_STATE_COMES_BACK) as RefundState[]
).filter((state) => REFUND_STATE_COMES_BACK[state]);

/**
 * Whether this order's record shows its money coming back, or already back: a refund in one of the
 * states above, or an amount on the row.
 *
 * One function because two buyer gates ask the same question about the same money, and two copies
 * of a money predicate drift apart on the next edit with both copies looking right on their own.
 * The question is not "does the column hold a word" - it is whether the buyer's money is still
 * here - so a `manual` or a `failed` row answers no, which is what makes the cancellation sentence
 * true of it again.
 */
export const refundRecordedOnOrder = (order?: RefundRecordFacts | null): boolean =>
  isRefundState(order?.refundStatus, REFUND_NOT_WAITING_ON_A_PERSON) ||
  Number(order?.refundedMinor ?? 0) > 0;

/**
 * The `where` that finds a stamp a chargeback wrote, for the two queries that match one: the
 * lost-chargeback close's compare-and-set and the win-clear.
 *
 * Four arms. Three answer the kind and the two ways a store can answer "no value here", which
 * are not the same question: `null` matches a field that is present and null, and `isSet: false`
 * asks for one that is missing. Which of the two a given connector treats as the same is its
 * rule and not ours, so both are asked and the redundant arm costs one comparison on a query
 * that runs once per close.
 *
 * The fourth answers a kind this code does not recognise. The readers fall back to the sentence
 * when the kind is not one of ours (`reconciliationKindOf`), so a row whose kind is a typo and
 * whose sentence is right is a dispute to every predicate that reads it - and without this arm
 * it matches none of the other three, which makes it a dispute to the readers and invisible to
 * the two writes that act on one. It excludes every known kind rather than just `dispute`, so a
 * real family in the field still decides on its own. Absent and null kinds keep their own two
 * arms, so this one does not have to mean "absent" in any connector's dialect.
 */
export const disputeStampWhere = (paymentIntentId?: string): Record<string, any> => ({
  // The payment id comes in here so the win-clear can match one payment's stamps through
  // this helper. It has to: the write it feeds is read by scripts/count-guard-check.js, which
  // cannot follow a spread inside an object literal, so both arms of that ternary are calls
  // to a helper it can follow rather than one literal and one call.
  ...(paymentIntentId ? { paymentIntentId } : {}),
  OR: [
    { reconciliationKind: "dispute" },
    { reconciliationKind: null, reconciliationReason: DISPUTE_RECONCILIATION_REASON },
    { reconciliationKind: { isSet: false }, reconciliationReason: DISPUTE_RECONCILIATION_REASON },
    {
      reconciliationKind: { notIn: [...RECONCILIATION_KINDS] },
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    },
  ],
});

/**
 * Whether a stamp was written by the expiry sweep for a payment still open at the provider.
 *
 * Read through `reconciliationKindOf`, like the four predicates above, so a row stamped before
 * row 1189 - kind absent, sentence present - still answers, and a row whose kind is a typo and
 * whose sentence is right still answers too.
 */
export const isPaymentUnconfirmedAtExpiry = (stamp?: ReconciliationStamp | null): boolean =>
  reconciliationKindOf(stamp) === "payment_unconfirmed_at_expiry";

/**
 * Whether a stamp was written by the expiry sweep because the provider could not be read.
 *
 * A different predicate from the one above on purpose: the two rows need different work, and a
 * screen that cannot tell them apart asks one person to do both.
 */
export const isProviderUnreachableAtExpiry = (stamp?: ReconciliationStamp | null): boolean =>
  reconciliationKindOf(stamp) === "provider_unreachable_at_expiry";

// Why a refund case was closed without a payout, as a value the writer records.
//
// The seller's card had no way to say why a closed case owed nothing: the close can clear the
// order's own refund status, and the card fell back to "this row records no amount". Prose
// cannot carry that fact. `refundReference` holds an admin's free-text hand-payout reference on
// the hand-settle path (case-decision.ts:993-1010, cases.ts:1994-2001), so classifying on the
// sentence in that column would decide a money fact from syntax and could not rule a hand
// settlement out. This is the structured fact instead, set by the writer that closes the case
// without a payout, and a row that does not carry it is a row nothing here can tell apart - it
// keeps the existing no-amount sentence, which is true of every close.
//
// The value names the recorded close and nothing else: not the amount the bank took, not which
// obligation it settled. A chargeback close accepts a loss up to the order total
// (reconciliation.ts:756-763, :896) and a later, different loss can qualify an older case, so a
// reason code that claimed the whole payment went back would be a claim the case record does
// not make.
export const CASE_REFUND_CLOSE_REASON = {
  /** A chargeback closed this case, and no payout was recorded for it. */
  chargebackClosedWithoutPayout: "chargeback_closed_without_payout",
} as const;

export type CaseRefundCloseReason = (typeof CASE_REFUND_CLOSE_REASON)[keyof typeof CASE_REFUND_CLOSE_REASON];

// The admin-facing reference the chargeback closes write, kept in one place so the two writers
// say one thing about one event. Operator text, unchanged: the seller never receives it.
const bankReturnedPayment = "the bank returned this payment to the buyer through a chargeback";
export const CASE_CHARGEBACK_CLOSE_DETAIL =
  `${bankReturnedPayment}, so the case was closed as settled without a hand payout`;
export const CASE_CHARGEBACK_DECISION_REFERENCE = `not paid by hand: ${bankReturnedPayment}`;
const bankReference = `not paid by hand: ${CASE_CHARGEBACK_CLOSE_DETAIL}`;

export const caseChargebackRefundReference = (reference?: string | null): string =>
  reference ? `${bankReference} (${reference})` : bankReference;

/**
 * The close reason a case row records, or null when it records none.
 *
 * Reads the column only. A legacy row - one closed before the column existed, or a hand
 * settlement whose reference happens to read like this one - answers null, and the card keeps
 * its no-amount sentence rather than guessing which close it was looking at.
 */
export const caseRefundCloseReasonOf = (row?: {
  refundCloseReason?: string | null;
} | null): CaseRefundCloseReason | null =>
  row?.refundCloseReason === CASE_REFUND_CLOSE_REASON.chargebackClosedWithoutPayout
    ? CASE_REFUND_CLOSE_REASON.chargebackClosedWithoutPayout
    : null;

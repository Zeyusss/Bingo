// The reasons and answers that mean the provider was ASKED about this order's refund and produced no
// usable state: it could not be read, now or for good, or what it answered could not be attributed to
// this order.
//
// The column's rule is that a null reading says nobody asked, and every one of these is somebody
// having asked. So the four facts are written down once, here, and read by everything that has to
// answer "was the provider asked?" - the reconcile sweep's `providerStateOnHandOver` and both doors
// that write a refund record.
//
// ONE TABLE, TWO VOCABULARIES. A pre-flight answer spells two of them differently from the manual
// reason the same fact carries (`partial` and `provider-partial`), so the pairing lives in the table
// rather than in each reader. A second list is how `provider-partial` stayed null on a row where the
// provider had been asked, and how a comment came to say "anything else leaves the reading null"
// while the sweep answered `unknown` for four of them.
//
// The types are the ones `processRefund.ts` declares, not repeated here as unions: this module is
// imported by the specs' mocks' targets, so it carries no runtime dependency and no type import from
// the service (a type import would be erased, but the direction is worth keeping clean).
export const NO_STATE_ANSWER_REASONS = {
  "provider-unreadable": "provider-unreadable",
  "provider-unreadable-permanent": "provider-unreadable-permanent",
  partial: "provider-partial",
  unattributable: "provider-unattributable",
} as const;

/** The same four facts in the vocabulary a `manual` result carries. */
export const MANUAL_REASONS_WITHOUT_A_STATE: readonly string[] = Object.values(NO_STATE_ANSWER_REASONS);

/** Whether this manual reason means the provider was asked and gave no usable state. */
export const manualReasonHasNoState = (reason: string | null | undefined): boolean =>
  reason != null && MANUAL_REASONS_WITHOUT_A_STATE.includes(reason);

/** The same question, for a pre-flight answer. */
export const answerHasNoState = (answer: string): boolean =>
  Object.prototype.hasOwnProperty.call(NO_STATE_ANSWER_REASONS, answer);

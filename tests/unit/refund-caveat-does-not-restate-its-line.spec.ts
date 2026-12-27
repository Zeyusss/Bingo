// A buyer on a hand-paid card refund read the same refusal twice, one sentence under the other.
//
// On a card order whose provider refused the refund and whose money a person is now paying back,
// the view's line is the refusal: the sentence `HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE`
// returns, which says the provider refused our request about the refund and that nothing is paid
// until a person has checked - one wording for both facts the stamp can mean. The view also
// carried a caveat, because `failureCaveat` attaches one whenever
// `order.refundFailed` is true and the status is neither `failed` nor `disputed` - and the caveat
// it attaches is the `failed` arm's sentence, which now ends by naming the contact page rather than
// promising that the team will settle it with the buyer directly (that promise is the other row,
// todo-01MAJZT8NF3C34SKGTZ0WK5Y9Y).
//
// So one fact arrived in two voices, the second one adding a promise of contact the product does
// not keep. The page prints both: the block's sentence paragraph and the caveat paragraph.
//
// The page's own duplicate guard could not stop it - `MONEY_STATES_THAT_SAY_THE_FAILURE` is empty,
// and it asks a different question (whether the fold's money fact already says the failure). The
// rule belongs where the caveat is decided: a caveat exists to say something the line does not.
//
// The suppression is targeted, and the second case here is what says so: a state whose line says
// nothing about the failed attempt keeps its caveat, because there the caveat is the only thing
// that reports it.
const { refundViewOf, refundCaveatOf } = require("../../packages/utils/refund-status");
const {
  HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE,
  HAND_REFUND_OWED_AFTER_REFUSAL_BY_PERSON_SENTENCE,
  REFUND_STATES,
} = require("../../packages/utils/refund-copy");

const refusedRow = () => ({
  id: "order-1",
  total: 500,
  paymentMethod: "card",
  refundStatus: "manual",
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundFailed: true,
  refundProviderRefusedAt: "2026-12-20T10:00:00.000Z",
  state: { moneyState: "manual_refused", status: "Paid" },
});

const failedRow = (refundStatus: string) => ({
  ...refusedRow(),
  refundStatus,
  refundProviderRefusedAt: null,
  state: { moneyState: refundStatus, status: "Paid" },
});

// The stamp behind `manual_refused` is written by both refusals - the refund itself and the check
// that would say whether one already exists - so the sentence it selects must not claim either fact.
// This pins the property rather than the wording, because the wording will change and the property
// is what a buyer is promised.
it("claims neither a send attempt nor that the money is owed, because one stamp carries both refusals", () => {
  const sentence = HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE;
  // The negatives name the claims rather than two historical strings: a plain "We sent the refund"
  // and "We still owe you this refund" both passed the narrower patterns, which is how a case made
  // only of negatives holds nothing. `sent`, `sending` and `request to send` are the send claim in
  // the shapes a copy edit writes; `owe`, `owed` and `due` are the owed claim's, `due` because "the
  // refund is due to you" says it without the word `owe`.
  expect(sentence).not.toMatch(/tried to send|attempt|sent\b|sending\b|request to send/i);
  expect(sentence).not.toMatch(/\bowe|\bowed|\bdue\b/i);
  // And one positive, because a sentence that simply never uses those words satisfies every
  // negative: the disclaimer the two facts require - that nobody can say whether the money has
  // already gone back - has to be there for the sentence to pass.
  expect(sentence).toMatch(/cannot yet confirm|nobody can say/i);
  expect(sentence).toMatch(/refused/i);
  // "A person has checked" is a condition, not a promise that someone is at it now: the row waits in
  // a queue, and nothing schedules anyone to open it. Either wording satisfies this - what the case
  // holds is that the sentence sends the buyer to a check before anything is paid.
  expect(sentence).toMatch(/person has checked|a person checks/i);
  // Nothing is paid until that check, and the buyer with money already back is told so plainly.
  expect(sentence).toMatch(/nothing will be paid until/i);
});

describe("the refund caveat beside a line that already says the failure", () => {
  it("is not carried on the state whose own line reports the provider's refusal", () => {
    const view = refundViewOf(refusedRow());
    // The line is the news and it is the whole of it: the attempt was made and refused.
    expect(view.line).toBe(HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE);
    // Nothing under it, because the second sentence would be the same fact in another voice.
    expect(refundCaveatOf(view)).toBeNull();
  });

  it("is carried on a state whose line says nothing about the failed attempt", () => {
    // A pending refund that failed to record: the line is about the money still owed, so the
    // failure is news and the caveat is the only place it is said.
    const view = refundViewOf(failedRow("pending"));
    expect(refundCaveatOf(view)).toBe(HAND_REFUND_OWED_AFTER_REFUSAL_BY_PERSON_SENTENCE);
  });

  it("is not carried on the failed or disputed arms, which are excluded already", () => {
    expect(refundCaveatOf(refundViewOf(failedRow("failed")))).toBeNull();
    expect(refundCaveatOf(refundViewOf(failedRow("disputed")))).toBeNull();
  });

  it("suppresses the caveat across the whole vocabulary only where the line is the refusal", () => {
    // The invariant behind the list, driven over every state a view can be built for rather than
    // over the one this cut names. A caveat is absent exactly when the line it would sit under is
    // the refusal itself, or when the arm is one whose own sentence forbids it. A state added to
    // the suppression list later whose line is something else reds here, because the two sides of
    // this expectation stop agreeing.
    const suppressed = (state: string) => {
      const view = refundViewOf(failedRow(state));
      const line = String(view.line ?? "");
      const forbidden = state === "failed" || state === "disputed";
      const lineIsTheRefusal = line === HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE;
      return { state, caveat: refundCaveatOf(view) === null, expected: forbidden || lineIsTheRefusal };
    };
    for (const state of REFUND_STATES) {
      const { state: name, caveat, expected } = suppressed(state);
      expect({ state: name, caveat }).toEqual({ state: name, caveat: expected });
    }
    // And the derived state this cut is about, which is not in REFUND_STATES because nothing
    // writes it: `refundStatusOf` folds a manual row whose provider refused into it.
    const derived = refundViewOf(refusedRow());
    expect(refundCaveatOf(derived)).toBeNull();
    expect(derived.line).toBe(HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE);
  });
});

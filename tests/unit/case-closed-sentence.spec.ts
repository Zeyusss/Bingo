import { CASE_CLOSED_NEXT_MOVE } from "@packages/utils/case-note";
import { closedCaseSentence, decidedCaseSentence } from "@packages/utils/case-closed-sentence";

// What a closed case says, in the order the arms are written.
//
// The arm that matters is the third one: a closed row whose reason this code cannot read - an
// older row, or a deployment serving before the column exists, where an absent field reads as null
// - must say only that the case is closed. It must never take the duplicate arm, because that is
// the one arm asserting something the record does not hold.
describe("a closed case's sentence", () => {
  const tail = `Only an admin can reopen it. ${CASE_CLOSED_NEXT_MOVE}`;

  it("says what was decided when there is an outcome", () => {
    expect(closedCaseSentence({ outcome: "full_refund" })).toBe(
      `Your case has been decided. The decision is a full refund of this order. This case is closed. ${tail}`,
    );
  });

  it("says nothing was decided when the case was closed as a duplicate", () => {
    const sentence = closedCaseSentence({ outcome: null, closeReason: "duplicate" });
    expect(sentence).toBe(
      `This case was closed as a duplicate of another case on this order. Nothing was decided here. ${tail}`,
    );
    expect(sentence).not.toContain("decided. The decision");
  });

  it("asserts nothing about a decision when the reason is absent, null or unknown", () => {
    // The deployment-order case and the legacy row, together: absent, null, and a reason this
    // code has never heard of all take the neutral arm.
    for (const closeReason of [undefined, null, "", "something-else"]) {
      const sentence = closedCaseSentence({ outcome: null, closeReason });
      expect(sentence).toBe(`This case is closed. ${tail}`);
      expect(sentence).not.toContain("duplicate");
      expect(sentence).not.toContain("decided");
    }
  });

  it("never renders a decision when the outcome is missing", () => {
    // The fall-through this replaces said "Your case has been decided." for a row that had no
    // decision, which is what put a false sentence on a collapsed duplicate. The type stops a
    // null at the call site; a null that arrives anyway - a cast, a legacy row read through
    // `any` - degrades to the neutral sentence rather than throwing on a buyer's money page.
    expect(decidedCaseSentence("" as unknown as string)).toBe("This case is closed.");
    expect(decidedCaseSentence(null as unknown as string)).toBe("This case is closed.");
    // And the whole closed sentence stays neutral for the same input.
    const sentence = closedCaseSentence({ outcome: null, closeReason: null });
    expect(sentence).not.toContain("decided. The decision");
  });
});

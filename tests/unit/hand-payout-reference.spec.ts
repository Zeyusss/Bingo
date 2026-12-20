// The rule both doors that record a hand payout share (packages/utils/hand-payout-reference.ts).
//
// The reference is the only thing on the record that ties the ledger row to the transfer that left
// through a bank, a wallet or a counter, so the two doors - the case route and the refund queue's
// settle route - take it from one definition rather than each keeping its own copy.
import {
  HAND_PAYOUT_REFERENCE_MAX,
  HAND_PAYOUT_REFERENCE_REQUIRED,
  handPayoutReference,
} from "../../packages/utils/hand-payout-reference";

describe("the hand payout reference", () => {
  it("stores a padded reference trimmed", () => {
    // A form posts what a person pasted, and a pasted bank line arrives with the spaces around it.
    expect(handPayoutReference("  vodafone-1 \n")).toBe("vodafone-1");
    expect(handPayoutReference("\tVODA 4471\t")).toBe("VODA 4471");
  });

  it("turns a reference of only spaces into nothing, which is what the route refuses", () => {
    // The refusal is on the empty answer, not on the raw field: without the trim a row of spaces
    // would record as a reference and the ledger row would still be a promise with a figure on it.
    expect(handPayoutReference("   ")).toBe("");
    expect(handPayoutReference("")).toBe("");
    expect(HAND_PAYOUT_REFERENCE_REQUIRED.reason).toBe("reference_required");
    expect(HAND_PAYOUT_REFERENCE_REQUIRED.code).toBe(400);
  });

  it("keeps the first 200 characters of a longer reference", () => {
    const kept = handPayoutReference("a".repeat(150) + "b".repeat(150));
    expect(kept).toHaveLength(HAND_PAYOUT_REFERENCE_MAX);
    expect(kept).toBe("a".repeat(150) + "b".repeat(50));
    expect(HAND_PAYOUT_REFERENCE_MAX).toBe(200);
  });

  it("has no reference for nothing at all", () => {
    expect(handPayoutReference(null)).toBe("");
    expect(handPayoutReference(undefined)).toBe("");
  });
});

// The vocabulary a no_refund decision's reason may come from, and the clause the buyer's
// sentence appends. A reason outside it, or none at all, answers null so the sentence is
// read exactly as it was before the vocabulary existed.
import { NO_REFUND_REASONS, noRefundReasonClause } from "../../apps/order-service/src/utils/case-rules";

describe("the no_refund reason vocabulary", () => {
  it("is exactly the three reasons, and each has a clause", () => {
    expect([...NO_REFUND_REASONS]).toEqual(["outside_policy", "claim_not_supported", "already_made_whole"]);
    for (const reason of NO_REFUND_REASONS) {
      expect(noRefundReasonClause(reason)).toBeTruthy();
    }
  });

  it("says the evidence did not get there, not that the buyer was caught out", () => {
    expect(noRefundReasonClause("claim_not_supported")).toBe("what the case said could not be shown for this order");
  });

  it("never claims money moved when the order was put right", () => {
    const clause = noRefundReasonClause("already_made_whole") as string;
    expect(clause).toBe("this order has already been put right");
    expect(clause).not.toMatch(/refund|paid|payment|money/i);
  });

  it("answers null for no reason and for one this build does not know", () => {
    expect(noRefundReasonClause(null)).toBeNull();
    expect(noRefundReasonClause("")).toBeNull();
    expect(noRefundReasonClause("seller_answered")).toBeNull();
  });
});

// A chargeback and a queued refund on the same order is the one shape where both
// screens point at the other: the refund queue asks a person to pay by hand, and
// the bank has already taken the money back. This is the rule that stops it, from
// one definition shared by the two routes that record a hand payout.
import {
  handPayoutBlockedByDispute,
} from "@packages/utils/reconciliation-chargeback";
import {
  DISPUTE_RECONCILIATION_REASON,
  LOST_CLAIM_RECONCILIATION_REASON,
} from "@packages/utils/reconciliation-reason";

describe("handPayoutBlockedByDispute", () => {
  it("blocks a row whose payment is in an open chargeback dispute, and names it", () => {
    const block = handPayoutBlockedByDispute({
      needsReconciliationAt: new Date(),
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    });
    expect(block.blocked).toBe(true);
    if (!block.blocked) throw new Error("unreachable");
    expect(block.lost).toBe(false);
    expect(block.message).toMatch(/chargeback dispute/);
    // The refusal says what to do next rather than only that it refused.
    // Asserted as the facts a person needs rather than as the sentence. The loss is recorded on the
    // reconciliation queue, and the figure that control asks for is what the bank took; a win still
    // says the refund is owed again and can be settled then, and says the row is cleared by the win
    // itself, so nobody goes looking for a place to record one. A `toBe` on the whole sentence would
    // make the next improvement a literal to update without reading what it says.
    expect(block.message).toMatch(/reconciliation queue/);
    expect(block.message).toMatch(/what the bank took/);
    // And what that recording does, because a person who reads it as a step before the refund goes
    // looking for the refund afterwards, on the screen where paying it again is the risk.
    expect(block.message).toMatch(/closes this row and cancels the refund/);
    expect(block.message).toMatch(/owed again/);
    expect(block.message).toMatch(/clears this row itself/);
    expect(block.message).toMatch(/nothing has to be recorded/);
  });

  it("blocks a row whose chargeback loss is already recorded, because the buyer has the money", () => {
    const block = handPayoutBlockedByDispute({
      chargebackLostAt: new Date(),
      chargebackLostMinor: 80_000,
    });
    expect(block.blocked).toBe(true);
    if (!block.blocked) throw new Error("unreachable");
    expect(block.lost).toBe(true);
    expect(block.message).toMatch(/already has the money/);
    expect(block.message).toMatch(/twice/);
  });

  it("treats the amount alone as a recorded loss, so a half-written row still blocks", () => {
    expect(handPayoutBlockedByDispute({ chargebackLostMinor: 1 }).blocked).toBe(true);
  });

  it("does not block on a stamp written for another reason", () => {
    // A paid-without-stock stamp is a different decision with a different way out;
    // blocking the payout on it would strand a refund the buyer is owed.
    const block = handPayoutBlockedByDispute({
      needsReconciliationAt: new Date(),
      reconciliationReason: LOST_CLAIM_RECONCILIATION_REASON,
    });
    expect(block.blocked).toBe(false);
  });

  it("does not block an ordinary queued refund", () => {
    expect(handPayoutBlockedByDispute({}).blocked).toBe(false);
    expect(handPayoutBlockedByDispute({ needsReconciliationAt: null, chargebackLostMinor: 0 }).blocked).toBe(false);
  });
});

describe("lostChargebackCloseable", () => {
  const { lostChargebackCloseable } = require("@packages/utils/reconciliation-chargeback");
  const paidStamped = () => ({
    status: "Paid",
    refundedMinor: 0,
    refundStatus: null,
    needsReconciliationAt: new Date(),
    reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  });

  it("closes a paid stamped row with no refund on it", () => {
    expect(lostChargebackCloseable(paidStamped())).toEqual({ ok: true });
  });

  it("marks a pending refund as needing the provider rather than refusing it", () => {
    // The order says a refund is in the refund path; whether the money is still moving
    // is at the provider, and the two answers need opposite things. A flat refusal here
    // is the sentence nobody could act on.
    const check = lostChargebackCloseable({ ...paidStamped(), refundStatus: "pending" });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.needsProviderCheck).toBe(true);
    expect(check.reason).toContain("payment provider");
  });

  it("still refuses a refund that really moved, with no provider question", () => {
    const check = lostChargebackCloseable({
      ...paidStamped(),
      refundStatus: "refunded",
      refundedMinor: 10000,
    });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.needsProviderCheck).toBeUndefined();
    expect(check.reason).toContain("refund is already recorded");
  });
});

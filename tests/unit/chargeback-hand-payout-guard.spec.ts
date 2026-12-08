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
    expect(block.message).toMatch(/reconciliation queue/);
    expect(block.message).toMatch(/won/);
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

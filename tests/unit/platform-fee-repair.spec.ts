import { planFeeRepair, splitSessionFee } from "../../packages/utils/platform-fee";

// A repair recomputes a fee that the checkout failed to write. Two things have to be true
// of it or it is worse than leaving the row alone: the number must be the one the charge
// actually took, and the split must be the one the live path would have written. The
// intent is a plain object here - the repair's arithmetic never needs the network.
const rows = [
  { id: "o1", total: 100, discountAmount: 0 },
  { id: "o2", total: 100, discountAmount: 0 },
];

describe("planFeeRepair", () => {
  it("records the application fee Stripe actually took, ahead of anything stamped", () => {
    const plan = planFeeRepair(
      { application_fee_amount: 2000, metadata: { platformFeeMinor: "500" } },
      rows,
      200,
    );
    expect(plan).toMatchObject({ ok: true, feeMinor: 2000, source: "application_fee_amount" });
  });

  it("falls back to the stamped fee when the charge carries no application fee", () => {
    const plan = planFeeRepair({ metadata: { platformFeeMinor: "2000" } }, rows, 200);
    expect(plan).toMatchObject({ ok: true, feeMinor: 2000, source: "metadata" });
  });

  it("refuses to invent a fee an intent does not carry", () => {
    expect(planFeeRepair({}, rows, 200)).toEqual({ ok: false, reason: "no_fee_on_intent" });
    // Zero is a rate an admin can choose, but a zero on the intent is not a fee a repair
    // can tell apart from "never written", so it is not repairable either.
    expect(planFeeRepair({ metadata: { platformFeeMinor: "0" } }, rows, 200)).toEqual({
      ok: false,
      reason: "no_fee_on_intent",
    });
  });

  it("says the seller holds the money when the charge was a destination charge", () => {
    const plan = planFeeRepair(
      { application_fee_amount: 2000, transfer_data: { destination: "acct_1" } },
      rows,
      200,
    );
    expect(plan).toMatchObject({ ok: true, fundsHeldBy: "seller" });
    expect(planFeeRepair({ application_fee_amount: 2000 }, rows, 200)).toMatchObject({
      fundsHeldBy: "platform",
    });
  });

  it("splits the fee the way the checkout splits it, and the shares sum to the fee", () => {
    const plan = planFeeRepair({ application_fee_amount: 2001 }, rows, 200);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.shares.reduce((sum, share) => sum + share.feeMinor, 0)).toBe(2001);
    expect(plan.shares).toEqual(splitSessionFee(rows, 2001, 200));
  });
});

describe("splitSessionFee", () => {
  it("weights a row on what it was worth before its own coupon", () => {
    // The second order carried a 100 code: it is worth 200 of the fee's denominator, not
    // 100, because that is what the fee was taken from.
    const shares = splitSessionFee(
      [
        { id: "a", total: 100, discountAmount: 0 },
        { id: "b", total: 100, discountAmount: 100 },
      ],
      3000,
      300,
    );
    expect(shares).toEqual([
      { id: "a", feeMinor: 1000 },
      { id: "b", feeMinor: 2000 },
    ]);
  });

  it("rebuilds the denominator from the rows when the session total is gone", () => {
    const shares = splitSessionFee(rows, 2000, 0);
    expect(shares).toEqual([
      { id: "o1", feeMinor: 1000 },
      { id: "o2", feeMinor: 1000 },
    ]);
  });

  it("puts the rounding remainder on the last row, so the shares sum to the fee", () => {
    const shares = splitSessionFee(
      [
        { id: "a", total: 33.33, discountAmount: 0 },
        { id: "b", total: 33.33, discountAmount: 0 },
        { id: "c", total: 33.34, discountAmount: 0 },
      ],
      1000,
      100,
    );
    expect(shares.reduce((sum, share) => sum + share.feeMinor, 0)).toBe(1000);
  });

  it("names no share for a session with no orders", () => {
    expect(splitSessionFee([], 2000, 200)).toEqual([]);
  });
});

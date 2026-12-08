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
    expect(planFeeRepair({ metadata: {} }, rows, 200)).toEqual({
      ok: false,
      reason: "no_fee_on_intent",
    });
  });

  it("records a fee of zero the intent carries, because a waived commission is a real fee", () => {
    // A rate an admin can set to 0, and Stripe reports the fee it took as 0. Reading that
    // zero as "missing" would leave a waived order unknown for good: feeUnknownForShop keeps
    // listing it and the shop never earns it, for a fee that was never owed.
    expect(planFeeRepair({ application_fee_amount: 0 }, rows, 200)).toMatchObject({
      ok: true,
      feeMinor: 0,
      source: "application_fee_amount",
    });
    expect(planFeeRepair({ metadata: { platformFeeMinor: "0" } }, rows, 200)).toMatchObject({
      ok: true,
      feeMinor: 0,
      source: "metadata",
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

  it("weights a coupon row even when the last row's remainder would hide the mistake", () => {
    // Two rows cannot tell a correct weight from a wrong one: whatever the weights are, the
    // remainder lands on the last row and the array comes out plausible. Three rows with the
    // coupon in the middle can, and the middle row's share is the weight doing the work.
    const shares = splitSessionFee(
      [
        { id: "a", total: 100, discountAmount: 0 },
        { id: "b", total: 100, discountAmount: 100 },
        { id: "c", total: 100, discountAmount: 0 },
      ],
      4000,
      300,
    );
    expect(shares).toEqual([
      { id: "a", feeMinor: 1333 },
      { id: "b", feeMinor: 2667 },
      { id: "c", feeMinor: 0 },
    ]);
  });

  it("puts the remainder on the last row when the session total exceeds its rows", () => {
    // With the rows summing to the session total the remainder is exactly zero, so "on the
    // last row" and "on the first row" produce the same array. A session total larger than
    // its rows leaves a remainder that says which one the code does.
    const shares = splitSessionFee(
      [
        { id: "a", total: 100, discountAmount: 0 },
        { id: "b", total: 100, discountAmount: 0 },
      ],
      2000,
      300,
    );
    expect(shares).toEqual([
      { id: "a", feeMinor: 666 },
      { id: "b", feeMinor: 1334 },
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

describe("planFeeRepair over a session that has already been paid", () => {
  // The rows the repair reads are paid orders - that is the state it runs in - and the split
  // must still account for the whole fee across them. An empty row list here is the failure
  // that matters: no shares, nothing written, and a report that looks like a guard working.
  it("gives the paid rows their shares and sums to the fee", () => {
    const paid = [
      { id: "p1", total: 500, discountAmount: 0, status: "Paid" },
      { id: "p2", total: 500, discountAmount: 0, status: "Paid" },
    ];
    const plan = planFeeRepair({ application_fee_amount: 10000 }, paid, 1000);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.shares).toEqual([
      { id: "p1", feeMinor: 5000 },
      { id: "p2", feeMinor: 5000 },
    ]);
    expect(plan.shares.reduce((sum, share) => sum + share.feeMinor, 0)).toBe(10000);
  });
});

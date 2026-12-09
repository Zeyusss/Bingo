// What a row still owes is the cap less the money that settled against it. The cap
// is incremental for a case decision - what THIS decision still owes - and the
// settled marker is the order's whole history, so the marker alone charges the
// decision for refunds that went back before it existed (row 1300). The base the
// cap was written beside is what tells the two apart.
import { refundStillOwedMinor } from "../../packages/utils/order-status";

describe("what a row with a cap still owes", () => {
  it("owes the whole decision when the money went back before the decision", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 300_00,
        refundSettledMinor: 500_00,
        refundSettledBaseMinor: 500_00,
      })
    ).toBe(300_00);
  });

  it("owes nothing when the money went back after the decision", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 300_00,
        refundSettledMinor: 500_00,
        refundSettledBaseMinor: 200_00,
      })
    ).toBe(0);
  });

  it("owes the decision less what settled since it was made", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 300_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 100_00,
      })
    ).toBe(200_00);
  });

  it("keeps a residual cap on the same arithmetic when the base is zero", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "pending",
        refundOwedMinor: 800_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 0,
      })
    ).toBe(600_00);
  });

  it("prices a row written before the base existed exactly as it did before", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 300_00,
        refundSettledMinor: 500_00,
      })
    ).toBe(300_00);
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 800_00,
        refundSettledMinor: 500_00,
      })
    ).toBe(500_00);
  });

  it("ignores a base on a row that records no cap", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: null, 
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 100_00,
      })
    ).toBe(800_00);
  });

  it("owes nothing on a refunded or disputed order, base or no base", () => {
    const row = {
      total: 1000,
      refundOwedMinor: 300_00,
      refundSettledMinor: 100_00,
      refundSettledBaseMinor: 0,
    };
    expect(refundStillOwedMinor({ ...row, refundStatus: "refunded" })).toBe(0);
    expect(refundStillOwedMinor({ ...row, refundStatus: "disputed" })).toBe(0);
  });
});

// The shapes that made a wrong number rather than a missing one: a base outliving the
// cap it was written for, and a new cap written without its own base.
describe("a cap is priced against the marker it was written beside", () => {
  it("prices a cancellation made after a case was reopened and a refund settled", () => {
    // Card order, 1,000.00. A 300.00 decision while nothing had settled, so its base is
    // 0. The case is reopened, which clears the cap (and, on this build, the base with
    // it). A 200.00 provider refund settles. The order is then cancelled, which writes
    // 800.00 of cap - the whole order less what already went back - with the marker as
    // it stands, 200.00.
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "pending",
        refundOwedMinor: 800_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 200_00,
      })
    ).toBe(800_00);
    // The same row with the case's base left behind reads 600.00, and the buyer is sent
    // 200.00 short with nothing saying so. That is the number this pair of writes exists
    // to prevent, and it is why the base is cleared with the cap and rewritten with the
    // next one.
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "pending",
        refundOwedMinor: 800_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 0,
      })
    ).toBe(600_00);
  });

  it("prices a rewritten cap from its own base, not the one before it", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 800_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 200_00,
      })
    ).toBe(800_00);
  });
});

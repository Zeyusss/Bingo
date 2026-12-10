// Row 1333. The one-off pass that fills the settled marker on refunds that moved before the
// column existed.
//
// The row's non-negotiable: this must never move money, and it must never restate a row a
// writer has already priced. So the cases below are about the four things that keep it
// narrow - it writes only the marker, only on a row whose status already says the refund
// settled, only when the marker is absent or zero, and only under a guard that refuses if
// the row moved while the pass ran - and about the figure it writes being the repo's own
// rule for such a row rather than a new one.
//
// What it must not do is as load-bearing as what it does: a queued row is the refund-owed
// pass's, a base is the decision's, and a stamp is only written when the ledger can prove
// when money last moved, because the stamp is what decides whether a hand refund can be
// priced at all.
const { planFor, writeWhere, markerMissing, QUEUED } = require("../../scripts/backfill-refund-settled.js");

const order = (over: any = {}) => ({
  id: "order-1",
  refundStatus: "refunded",
  refundedMinor: 300_00,
  refundSettledMinor: null,
  refundSettledAt: null,
  ...over,
});

describe("backfill-refund-settled: what it writes", () => {
  it("writes the committed total on a settled row whose marker is absent", () => {
    const plan = planFor(order(), null);
    expect(plan.write).toBe(true);
    expect(plan.refundSettledMinor).toBe(300_00);
    expect(plan.reason).toBe("settled_before_marker");
  });

  it("treats a zero marker as missing, because no movement produced that zero", () => {
    const plan = planFor(order({ refundSettledMinor: 0 }), null);
    expect(plan.write).toBe(true);
    expect(plan.refundSettledMinor).toBe(300_00);
    expect(markerMissing(0)).toBe(true);
    expect(markerMissing(null)).toBe(true);
    expect(markerMissing(undefined)).toBe(true);
    expect(markerMissing(1)).toBe(false);
  });

  it("carries the last movement the ledger proves, and writes no stamp when there is none", () => {
    const at = new Date("2026-12-05T10:00:00.000Z");
    expect(planFor(order(), at).refundSettledAt).toEqual(at);
    expect(planFor(order(), null).refundSettledAt).toBeNull();
  });
});

describe("backfill-refund-settled: what it refuses to touch", () => {
  it("never restates a row a writer has already priced", () => {
    const plan = planFor(order({ refundSettledMinor: 150_00 }), null);
    expect(plan.write).toBe(false);
    expect(plan.reason).toBe("already_marked");
  });

  it("leaves queued rows to the refund-owed pass", () => {
    for (const status of QUEUED) {
      const plan = planFor(order({ refundStatus: status }), null);
      expect(plan.write).toBe(false);
      expect(plan.reason).toBe("queued");
    }
  });

  it("leaves a row that is not settled at all, even with a marker missing", () => {
    for (const status of ["pending", "failed", "", null, undefined]) {
      const plan = planFor(order({ refundStatus: status }), null);
      expect(plan.write).toBe(false);
      expect(plan.reason).toBe("not_settled");
    }
  });

  it("writes nothing on a settled row with no committed money", () => {
    const plan = planFor(order({ refundedMinor: 0 }), null);
    expect(plan.write).toBe(false);
    expect(plan.reason).toBe("nothing_committed");
  });
});

describe("backfill-refund-settled: the guard the write runs under", () => {
  it("requires the row to still be the one that was read", () => {
    const where = writeWhere(order({ refundSettledMinor: 0 }));
    expect(where.id).toBe("order-1");
    expect(where.refundStatus).toBe("refunded");
    expect(where.refundedMinor).toBe(300_00);
    // The marker must still be absent or zero, so a settle that landed mid-run is not
    // overwritten with a total taken before it.
    expect(where.OR).toEqual([
      { refundSettledMinor: null },
      { refundSettledMinor: { isSet: false } },
      { refundSettledMinor: 0 },
    ]);
  });
});

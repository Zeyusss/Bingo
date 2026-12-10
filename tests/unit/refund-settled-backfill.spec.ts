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
// pass's, a base is the decision's, and a stamp is only written when the refund's own ledger
// row proves when it moved, because the stamp is what decides whether a hand refund can be
// priced at all. A stamp from any other movement on the order lands later than the refund
// did and turns a payable row into "unprovable", so the lookup is asserted, not just the
// plan.
//
// The last group drives `main` against a fake client rather than the plan alone: a plan
// nobody calls is a plan, and the write path is where "report only" and "writes once under
// the guard" actually live.
const {
  planFor,
  writeWhere,
  markerMissing,
  refundMovementLookup,
  STAMP_ENTRY_TYPES,
  QUEUED,
  main,
} = require("../../scripts/backfill-refund-settled.js");

const order = (over: any = {}) => ({
  id: "order-1",
  refundStatus: "refunded",
  refundedMinor: 300_00,
  refundSettledMinor: null,
  refundSettledAt: null,
  ...over,
});

const at = new Date("2026-12-05T10:00:00.000Z");

// A client shaped like the two reads and the one write this pass makes. `updateMany`
// answers one matched row unless a case says otherwise.
const fakeClient = (
  rows: any[],
  movement: any = { createdAt: at },
  updateMany = jest.fn(async () => ({ count: 1 }))
) => ({
  orders: { findMany: jest.fn(async () => rows), updateMany },
  ledger_entries: { findFirst: jest.fn(async () => movement) },
  $disconnect: jest.fn(async () => undefined),
});

const quiet = () => undefined;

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

  it("carries the refund's own movement as the stamp, and writes no stamp when there is none", () => {
    expect(planFor(order(), at).refundSettledAt).toEqual(at);
    expect(planFor(order(), null).refundSettledAt).toBeNull();
  });

  it("keeps a stamp the row already carries instead of restating it", () => {
    const existing = new Date("2026-11-01T09:00:00.000Z");
    const plan = planFor(order({ refundSettledAt: existing }), at);
    expect(plan.write).toBe(true);
    expect(plan.refundSettledMinor).toBe(300_00);
    // The marker is the blank this pass fills; the stamp is not.
    expect(plan.refundSettledAt).toBeNull();
    expect(plan.reason).toBe("settled_before_marker_stamp_kept");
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

describe("backfill-refund-settled: the stamp comes from the refund and nothing else", () => {
  it("asks the ledger only for the refund's own movement", () => {
    // This is the finding that stranded rows: without the entryType filter the lookup
    // answers with whichever movement was written last on the order.
    expect(refundMovementLookup("order-1")).toEqual({
      where: { orderId: "order-1", entryType: { in: ["refund"] } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    expect(STAMP_ENTRY_TYPES).toEqual(["refund"]);
  });

  it("runs that lookup for each row rather than the newest entry on the order", async () => {
    const client = fakeClient([order()], { createdAt: at });
    await main({ apply: false, prisma: client as any, log: quiet });
    expect(client.ledger_entries.findFirst).toHaveBeenCalledTimes(1);
    expect(client.ledger_entries.findFirst).toHaveBeenCalledWith(refundMovementLookup("order-1"));
  });

  it("writes no stamp at all when the order has no refund movement of its own", async () => {
    const client = fakeClient([order()], null);
    await main({ apply: true, prisma: client as any, log: quiet });
    const [args] = (client.orders.updateMany as jest.Mock).mock.calls[0];
    expect(args.data).toEqual({ refundSettledMinor: 300_00 });
    expect("refundSettledAt" in args.data).toBe(false);
  });
});

describe("backfill-refund-settled: the guard the write runs under", () => {
  it("requires the row to still be the one that was read", () => {
    const where = writeWhere(order({ refundSettledMinor: 0 }));
    expect(where.id).toBe("order-1");
    expect(where.refundStatus).toBe("refunded");
    expect(where.refundedMinor).toBe(300_00);
    // A row soft-deleted between the read and the write is not written on.
    expect(where.isDeleted).toBe(false);
    // The marker must still be absent or zero, so a settle that landed mid-run is not
    // overwritten with a total taken before it.
    expect(where.AND[0].OR).toEqual([
      { refundSettledMinor: null },
      { refundSettledMinor: { isSet: false } },
      { refundSettledMinor: 0 },
    ]);
  });

  it("also refuses when a stamp appeared while the pass ran", () => {
    const plan = planFor(order(), at);
    const where = writeWhere(order(), plan);
    expect(where.AND[1].OR).toEqual([
      { refundSettledAt: null },
      { refundSettledAt: { isSet: false } },
    ]);
    // Nothing to protect when this pass is not writing a stamp.
    expect(writeWhere(order(), planFor(order({ refundSettledAt: at }), at)).AND).toHaveLength(1);
  });
});

describe("backfill-refund-settled: the pass itself", () => {
  it("writes nothing when it is report-only", async () => {
    const client = fakeClient([order()]);
    const result = await main({ apply: false, prisma: client as any, log: quiet });
    expect(client.orders.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
  });

  it("writes once, under the guard, when it is applied", async () => {
    const client = fakeClient([order()]);
    const result = await main({ apply: true, prisma: client as any, log: quiet });
    expect(client.orders.updateMany).toHaveBeenCalledTimes(1);
    const [args] = (client.orders.updateMany as jest.Mock).mock.calls[0];
    expect(args.data).toEqual({ refundSettledMinor: 300_00, refundSettledAt: at });
    expect(args.where.isDeleted).toBe(false);
    expect(args.where.AND[1].OR).toEqual([
      { refundSettledAt: null },
      { refundSettledAt: { isSet: false } },
    ]);
    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
  });

  it("counts a row that moved under it as skipped, not written", async () => {
    const client = fakeClient([order()], { createdAt: at }, jest.fn(async () => ({ count: 0 })));
    const result = await main({ apply: true, prisma: client as any, log: quiet });
    expect(result).toEqual({ written: 0, skipped: 1, failed: 0 });
  });

  it("carries on past a row that throws, and reports the counts", async () => {
    const rows = [order({ id: "order-1" }), order({ id: "order-2" })];
    const updateMany = jest
      .fn()
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce({ count: 1 });
    const client = fakeClient(rows, { createdAt: at }, updateMany);
    const result = await main({ apply: true, prisma: client as any, log: quiet });
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ written: 1, skipped: 0, failed: 1 });
  });
});

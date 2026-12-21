// Row 1333, second half. The refund-owed pass finishes an order whose case is already
// settled by flipping it to "refunded" - and that flip has to write the settled marker too.
//
// Without it the row lands in exactly the shape backfill-refund-settled.js exists to repair
// (refunded, committed money, no marker), so the pair only covers every row when owed runs
// before settled. Order-dependent repair is not a repair, so the marker is written here,
// from the payout's own ledger row, which is the only thing that proves both the figure and
// the moment. A case's decision amount is what it decided, not what was paid.
const {
  payoutFor,
  settledMarkerData,
  finishSettledOrder,
} = require("../../scripts/backfill-refund-owed.js");

const at = new Date("2026-12-05T10:00:00.000Z");

const order = (over: any = {}) => ({
  id: "order-1",
  refundStatus: "manual_pending",
  refundSettledMinor: null,
  refundSettledAt: null,
  ...over,
});

const client = (payout: any = { amountMinor: 200_00, createdAt: at }) => ({
  ledger_entries: { findFirst: jest.fn(async () => payout) },
  orders: { updateMany: jest.fn(async () => ({ count: 1 })) },
});

const quiet = () => undefined;

describe("refund-owed: the settled marker it writes on a finished order", () => {
  it("asks for the payout row the settle route wrote for this case", () => {
    expect(payoutFor("case-1")).toEqual({
      where: { caseId: "case-1", entryType: "cod_settlement" },
      orderBy: { createdAt: "desc" },
      select: { amountMinor: true, createdAt: true },
    });
  });

  it("writes what moved and when, not the case's decision amount", () => {
    expect(settledMarkerData(order(), { amountMinor: 200_00, createdAt: at })).toEqual({
      refundSettledMinor: 200_00,
      refundSettledAt: at,
    });
  });

  it("writes nothing when the case has no payout row, rather than inventing a figure", () => {
    expect(settledMarkerData(order(), null)).toEqual({});
    expect(settledMarkerData(order(), { amountMinor: 0, createdAt: at })).toEqual({});
  });

  it("never restates a marker that is already there", () => {
    expect(settledMarkerData(order({ refundSettledMinor: 50_00 }), { amountMinor: 200_00, createdAt: at })).toEqual({});
  });

  it("keeps a stamp the order already carries and still fills the marker", () => {
    const earlier = new Date("2026-11-01T09:00:00.000Z");
    expect(
      settledMarkerData(order({ refundSettledAt: earlier }), { amountMinor: 200_00, createdAt: at })
    ).toEqual({ refundSettledMinor: 200_00 });
  });
});

describe("refund-owed: the flip itself", () => {
  it("writes nothing when the pass is report-only", async () => {
    const fake = client();
    const written = await finishSettledOrder({
      prisma: fake as any,
      order: order(),
      settled: { id: "case-1" },
      dryRun: true,
      log: quiet,
    });
    expect(written).toBe(0);
    expect(fake.orders.updateMany).not.toHaveBeenCalled();
    // It still reads the payout, so the report says what the apply would write.
    expect(fake.ledger_entries.findFirst).toHaveBeenCalledWith(payoutFor("case-1"));
  });

  it("flips the order and carries the marker in the same write", async () => {
    const fake = client();
    const written = await finishSettledOrder({
      prisma: fake as any,
      order: order(),
      settled: { id: "case-1" },
      dryRun: false,
      log: quiet,
    });
    expect(written).toBe(1);
    expect(fake.orders.updateMany).toHaveBeenCalledTimes(1);
    const [args] = (fake.orders.updateMany as jest.Mock).mock.calls[0];
    // The marker figures as the pass read them are in the guard, not only the status: a case settle
    // or the queue settle landing between the read and this write records a marker, and a write that
    // pinned the status alone would overwrite it with a figure measured before it existed.
    expect(args.where).toEqual({
      id: "order-1",
      refundStatus: "manual_pending",
      AND: [
        { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
        { OR: [{ refundSettledAt: null }, { refundSettledAt: { isSet: false } }] },
      ],
    });
    expect(args.data).toEqual({
      refundStatus: "refunded",
      refundOwedMinor: null,
      refundSettledBaseMinor: null,
      refundNote: null,
      refundSettledMinor: 200_00,
      refundSettledAt: at,
    });
  });

  it("pins no marker when the order already carries one, so a marked row still flips", async () => {
    // The pin is the absence this pass read. A row that already carries a marker is one this write
    // adds nothing to, and pinning an absence there would make the guard match nothing - the flip
    // would stop happening on exactly the rows it is meant to finish.
    const fake = client();
    await finishSettledOrder({
      prisma: fake as any,
      order: order({ refundSettledMinor: 50_00, refundSettledAt: at }),
      settled: { id: "case-1" },
      dryRun: false,
      log: quiet,
    });
    const [args] = (fake.orders.updateMany as jest.Mock).mock.calls[0];
    expect(args.where).toEqual({ id: "order-1", refundStatus: "manual_pending" });
  });

  it("clears the base with the cap, so a base cannot outlive the cap it was measured from", async () => {
    // prisma/schema.prisma:584-590 states the rule and names the harm: a base that
    // outlives its cap prices the next cap against a figure from an older obligation,
    // which reads as a smaller amount owed rather than as an error - a case decided at
    // 0, reopened, a 200.00 refund settled, then cancelled, and the cancellation's
    // 800.00 cap priced against the stale 0 reads 600.00 and the buyer is 200.00 short.
    // This flip clears refundOwedMinor, so it has to clear the base in the same write.
    const fake = client();
    await finishSettledOrder({
      prisma: fake as any,
      order: order(),
      settled: { id: "case-1" },
      dryRun: false,
      log: quiet,
    });
    const [args] = (fake.orders.updateMany as jest.Mock).mock.calls[0];
    expect("refundSettledBaseMinor" in args.data).toBe(true);
    expect(args.data.refundSettledBaseMinor).toBeNull();
  });

  it("writes the flip with no marker keys at all when nothing proves the payout", async () => {
    const fake = client(null);
    await finishSettledOrder({
      prisma: fake as any,
      order: order(),
      settled: { id: "case-1" },
      dryRun: false,
      log: quiet,
    });
    const [args] = (fake.orders.updateMany as jest.Mock).mock.calls[0];
    expect(args.data).toEqual({
      refundStatus: "refunded",
      refundOwedMinor: null,
      refundSettledBaseMinor: null,
      refundNote: null,
    });
    expect("refundSettledMinor" in args.data).toBe(false);
    expect("refundSettledAt" in args.data).toBe(false);
  });
});

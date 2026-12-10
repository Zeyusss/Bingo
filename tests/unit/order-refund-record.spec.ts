// What an order records about its refund. The case decision caps itself at the
// order total minus refundedMinor, so a path that writes the status without the
// amount lets a later decision pay the buyer the whole order again.
// the module now also holds the one writer of refundedMinor, which needs the
// client; this spec only reads the pure helpers
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { $transaction: jest.fn() } }));

import {
  orderTotalMinor,
  refundRecord,
  releaseRefundedMinor,
  settledMinorOf,
} from "../../apps/order-service/src/utils/order-refund-record";

describe("orderTotalMinor", () => {
  it.each([
    [120, 120_00],
    [80.5, 80_50],
    [0.29, 29],
    [null, 0],
    [undefined, 0],
  ])("reads %p as %p minor units", (total, expected) => {
    expect(orderTotalMinor(total as any)).toBe(expected);
  });

  it("rounds rather than truncating a total with a third decimal", () => {
    // A total that came out of a percentage discount can carry one. Truncating
    // would leave a piastre the buyer is owed out of the cap.
    expect(orderTotalMinor(10.005)).toBe(1001);
  });
});

describe("refundRecord", () => {
  it("records a settled refund with its amount, and ends the reservation and the note", () => {
    // A row that a case or the queue had marked with a committed amount and a note
    // about why the refund was waiting must not keep either once the money is back:
    // the amount reads as still owed and the note is operator copy that can name a
    // provider error.
    expect(refundRecord(true, 120)).toEqual({
      refundStatus: "refunded",
      refundedMinor: 120_00,
      refundOwedMinor: null, refundSettledBaseMinor: null,
      refundNote: null,
    });
  });

  it("leaves a pending row's committed amount and note where they are", () => {
    // A pending row is still in the refund queue, where refundOwedMinor is the
    // amount a person pays and refundNote is why the row is there. Clearing them on
    // this arm would change what a settle click pays out.
    //
    // The amount is committed either way: the reconciliation job will finish it, and
    // a case must not decide it again on top.
    expect(refundRecord(false, 120)).toEqual({ refundStatus: "pending", refundedMinor: 120_00 });
    expect(refundRecord(false, 120)).not.toHaveProperty("refundOwedMinor");
    expect(refundRecord(false, 120)).not.toHaveProperty("refundNote");
  });
});

describe("releaseRefundedMinor", () => {
  const txWith = (recorded: number, written = 1) => ({
    orders: {
      findUnique: jest.fn(async () => ({ refundedMinor: recorded })),
      updateMany: jest.fn(async () => ({ count: written })),
    },
  });

  it("takes the reservation back off the order", async () => {
    const tx = txWith(80_00);
    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 30_00 });
    expect(result).toEqual({ ok: true, refundedTotal: 50_00 });
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", refundedMinor: 80_00 },
      data: expect.objectContaining({ refundedMinor: { decrement: 30_00 } }),
    });
  });

  it("does not take it twice", async () => {
    // A reopen, a cancelled payout and a retry of either can all land here. The
    // second release finds less than it was asked to take and reports that instead
    // of pushing the order's total below zero or off the books.
    const tx = txWith(50_00);
    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 80_00 });
    expect(result).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("reports a lost race so the caller can retry rather than assume it released", async () => {
    const tx = txWith(80_00, 0);
    const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 30_00 });
    expect(result).toEqual({ ok: false, reason: "conflict" });
  });
});

describe("settledMinorOf", () => {
  it("answers with the marker whenever the row has one", () => {
    // The marker is the answer even when the status disagrees: a row can be
    // `manual_pending` with money already arrived, and that is what the column is for.
    expect(settledMinorOf({ refundSettledMinor: 5000, refundStatus: "manual_pending", refundedMinor: 20000 })).toBe(5000);
    // Zero is a marker, not an absence.
    expect(settledMinorOf({ refundSettledMinor: 0, refundStatus: "refunded", refundedMinor: 20000 })).toBe(0);
  });

  it("reads a markerless row by the status the writer already reads", () => {
    // A row written before the column existed: `refunded` is the status that meant the
    // refund settled, and it is the same rule `settledMarkerFor` writes a first marker
    // with, so the reader cannot say "unknown" where the writer would say "all of it".
    expect(settledMinorOf({ refundSettledMinor: null, refundStatus: "refunded", refundedMinor: 20000 })).toBe(20000);
    // Any other status means none of the committed money is proven to have moved.
    expect(settledMinorOf({ refundSettledMinor: null, refundStatus: "manual_pending", refundedMinor: 20000 })).toBe(0);
    expect(settledMinorOf({ refundSettledMinor: null, refundStatus: null, refundedMinor: 20000 })).toBe(0);
  });

  it("never answers a negative figure", () => {
    expect(settledMinorOf({ refundSettledMinor: -500, refundStatus: "refunded", refundedMinor: 20000 })).toBe(0);
    expect(settledMinorOf({ refundSettledMinor: null, refundStatus: "refunded", refundedMinor: null })).toBe(0);
  });
});

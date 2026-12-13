// The admin route that records what an order's refund owes.
//
// Both no-cap refusals tell a person to "record what is owed on the order first", and no route wrote
// it from a person's input: the writers were the cancel and expiry computation, a case decision, the
// restore, the sweep and the backfill script. A capless reconciliation row was told to do something
// no endpoint did, and stayed there.
//
// Two things this file exists to pin, both found after the first cut:
//  - a blank amount is a refusal, not a clear. The first version unset the column, and the page sent
//    Number("abc") which JSON.stringify turns into null - so a typo erased a figure a person had set
//    and reported it as done;
//  - the route parses the value itself. Number() accepts [], [2500], true and false as 0, 2500, 1
//    and 0, so "recorded 1 piastre" from a boolean was reachable.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { updateMany: jest.fn(), findUnique: jest.fn(async () => ({ total: 1000 })) },
    audit_logs: { create: jest.fn(async () => ({})) },
    // The write and its audit entry run in one transaction, so the double has to open one.
    $transaction: jest.fn(async (fn: any) => fn(prismaMockDb)),
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { recordRefundOwed } from "../../apps/order-service/src/controllers/order/refund-owed";

const db = prisma as any;
const prismaMockDb = db;
const ORDER_ID = "6512a1b2c3d4e5f607182911";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const post = async (body: Record<string, unknown>, id: string = ORDER_ID, total: number | null = 1000) => {
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.orders.findUnique.mockResolvedValue({ total, refundedMinor: 0 });
  const res = makeRes();
  const next = jest.fn();
  await recordRefundOwed({ params: { id }, body, user: { id: "admin-1" } } as any, res as any, next);
  const write = db.orders.updateMany.mock.calls[0]?.[0];
  return { res, next, write, answer: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.audit_logs.create.mockResolvedValue({});
});

describe("recording what a refund owes", () => {
  it("stores a submitted zero as zero, and answers with the figure it recorded", async () => {
    const { write, answer } = await post({ amountMinor: "0", reason: "Looked at the provider, nothing is owed." });

    expect(write.data.refundOwedMinor).toBe(0);
    expect(write.data.refundOwedMinor).not.toBeNull();
    expect(answer).toEqual({ success: true, refundOwedMinor: 0 });
  });

  it("accepts a plain number as well as the digits the form sends", async () => {
    const { write, answer } = await post({ amountMinor: 25000, reason: "The provider shows it still owed." });

    expect(write.data.refundOwedMinor).toBe(25000);
    expect(answer.refundOwedMinor).toBe(25000);
  });

  it("refuses a blank amount instead of clearing a figure", async () => {
    // The page used to send null here and the route unset the column, so pressing the button on an
    // empty form erased a figure somebody had set - with nothing to tell that from a typo.
    for (const body of [
      { reason: "Typed nothing." },
      { amountMinor: "", reason: "Typed nothing." },
      { amountMinor: "   ", reason: "Typed nothing." },
      { amountMinor: null, reason: "Typed nothing." },
    ]) {
      jest.clearAllMocks();
      db.audit_logs.create.mockResolvedValue({});
      const { res, write } = await post(body);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(write).toBeUndefined();
      expect(db.audit_logs.create).not.toHaveBeenCalled();
    }
  });

  it("refuses a value that is not a number of piastres, including the shapes Number() accepts", async () => {
    // Number([]) is 0, Number([2500]) is 2500, Number(true) is 1, Number(false) is 0: a route that
    // parsed with Number() would record "1 piastre" for a boolean and report success.
    for (const amountMinor of ["abc", "2500.5", "-1", [], [2500], true, false, {}, 12.5, -1]) {
      jest.clearAllMocks();
      const { res, write } = await post({ amountMinor, reason: "Anything." });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(write).toBeUndefined();
    }
  });

  it("refuses a figure with no reason, and writes nothing", async () => {
    const { res, write } = await post({ amountMinor: "5000" });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(write).toBeUndefined();
  });

  it("records who set it, what they set, and why, in the same transaction as the write", async () => {
    await post({ amountMinor: "25000", reason: "The provider shows 250.00 EGP still owed." });

    // One transaction: the figure and the entry that says why it is that figure land together.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    const entry = db.audit_logs.create.mock.calls[0][0].data;
    expect(entry.action).toBe("order.refund_owed_recorded");
    expect(entry.targetId).toBe(ORDER_ID);
    expect(entry.actorId).toBe("admin-1");
    expect(entry.metadata).toEqual({ amountMinor: 25000, reason: "The provider shows 250.00 EGP still owed." });
  });

  it("fails the write when the audit entry cannot be written", async () => {
    // writeAuditLog is asked to throw inside the transaction, so a figure without its provenance is
    // never committed - the entry is the only record of why the number is what it is.
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    db.audit_logs.create.mockRejectedValue(new Error("audit down"));
    const res = makeRes();
    const next = jest.fn();

    await recordRefundOwed(
      { params: { id: ORDER_ID }, body: { amountMinor: "100", reason: "x" }, user: { id: "a" } } as any,
      res as any,
      next,
    );

    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(next).toHaveBeenCalled();
  });

  it("refuses a figure larger than the order took, and records nothing", async () => {
    // 1000.00 EGP order, 1000.01 submitted. Nothing pays it, but the queue would show a "still owed"
    // figure no order can owe and the person would be told it was recorded.
    const { res, write } = await post({ amountMinor: "100001", reason: "Fat finger." }, ORDER_ID, 1000);

    expect(res.status).toHaveBeenCalledWith(400);
    // Through formatEgp: the sentence is rendered verbatim beside the row, so a 12,500 total has to
    // read "12,500.00 EGP" like every other screen.
    expect(String(res.json.mock.calls[0][0].message)).toContain("1,000.00 EGP");
    expect(write).toBeUndefined();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("accepts a figure equal to the order's total, because an order refunded in full owes all of it", async () => {
    const { write, answer } = await post({ amountMinor: "100000", reason: "Refunded in full." }, ORDER_ID, 1000);

    expect(write.data.refundOwedMinor).toBe(100000);
    expect(answer.refundOwedMinor).toBe(100000);
  });

  it("bounds at what the order has left, not at its whole total", async () => {
    // A 1,000.00 order that has already returned 600.00: a cap of the whole total would let a
    // decision pay the same money twice, so 400.00 is the most this row can owe.
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    db.orders.findUnique.mockResolvedValue({ total: 1000, refundedMinor: 60000 });
    const res = makeRes();
    await recordRefundOwed(
      { params: { id: ORDER_ID }, body: { amountMinor: "40001", reason: "Fat finger." }, user: { id: "a" } } as any,
      res as any,
      jest.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(400);
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).toContain("400.00 EGP");
    expect(message).toContain("1,000.00 EGP");
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("refuses a figure when the order records no total, and says so without printing a zero", async () => {
    const { res, write } = await post({ amountMinor: "100", reason: "Anything." }, ORDER_ID, null);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(write).toBeUndefined();
    // Not only the status: without this the no-total arm can be deleted and `100 > null` falls into
    // the over-total branch, which also answers 400 - and prints "0.00 EGP" for an order that records
    // no total, which is the absent-as-zero defect arriving through the sentence.
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).toContain("records no total");
    expect(message).not.toContain("0.00 EGP");
  });

  it("answers 404 for an order that is gone, rather than reporting a write it did not make", async () => {
    db.orders.findUnique.mockResolvedValue(null);
    const res = makeRes();
    await recordRefundOwed({ params: { id: ORDER_ID }, body: { amountMinor: "100", reason: "x" }, user: { id: "a" } } as any, res as any, jest.fn());

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

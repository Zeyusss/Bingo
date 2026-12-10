// The way out of an unattributed refund. The webhook marks every order on a
// payment it cannot place, which puts every case on them on hold; an admin who
// settles it in Stripe clears the mark here, and the amount has to go with it or
// the next decision pays the whole total again.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => {
  const tx = { orders: { findUnique: jest.fn(), updateMany: jest.fn() }, case_events: { create: jest.fn() } };
  const prisma: any = {
    order_cases: { findUnique: jest.fn() },
    orders: { findUnique: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { clearUnattributedRefund } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const tx = db.__tx;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = async (body: Record<string, any>) => {
  const res = makeRes();
  await clearUnattributedRefund(
    { params: { id: "case-1" }, body, user: { id: "admin-1" } } as any,
    res,
    jest.fn()
  );
  return res;
};

const marked = {
  id: "order-1",
  total: 80,
  refundUnattributedAt: new Date("2026-12-01T10:00:00Z"),
};

describe("a clear that adds nothing", () => {
  it("unmarks the order on a fully refunded order instead of refusing the amount", async () => {
    // The admin is only saying none of this refund belonged to the order. The order
    // is already refunded in full, and "there is nothing left to refund" is an
    // answer to a question they did not ask.
    db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: 80_00 });
    tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 80_00,
      refundUnattributedAt: new Date("2026-12-01T10:00:00Z"),
    });

    const res = await run({ amountMinor: 0 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 0, refundedMinor: 80_00 });
    // the mark is cleared and the event recorded, but nothing is added to the total
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: expect.objectContaining({ refundUnattributedAt: null }),
    });
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "refund_attributed", amountMinor: 0 }),
    });
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1" });
  db.orders.findUnique.mockResolvedValue({ ...marked });
  // the read inside the transaction is the authoritative one
  tx.orders.findUnique.mockResolvedValue({
    refundedMinor: null,
    refundUnattributedAt: new Date("2026-12-01T10:00:00Z"),
  });
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
});

describe("clearing an unattributed refund", () => {
  it("clears the mark, adds the amount to the order and names the admin who did it", async () => {
    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    // the amount is added by the one writer, guarded on what it read
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }] },
      data: { refundedMinor: 30_00, updatedAt: expect.any(Date)      },
    });
    // and the mark is cleared in the same transaction, never without the amount
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { refundUnattributedAt: null, updatedAt: expect.any(Date)      },
    });
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        caseId: "case-1",
        actorType: "admin",
        actorId: "admin-1",
        kind: "refund_attributed",
        amountMinor: 30_00,
      }),
    });
  });

  it("adds to what the order already had refunded, so the cap does not jump back up", async () => {
    // 20.00 was already recorded on this order and the unattributed refund was
    // another 10.00. Assigning 10.00 over the 20.00 would leave the cap at 70.00
    // when only 30.00 had gone back, and the next full refund would pay the buyer
    // 20.00 more than the order was worth.
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 20_00, refundUnattributedAt: new Date() });
    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", refundedMinor: 20_00 },
      data: { refundedMinor: { increment: 10_00 }, updatedAt: expect.any(Date)      },
    });
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: "refund_attributed",
        amountMinor: 10_00,
        note: expect.stringContaining("now 30.00 EGP"),
      }),
    });
  });

  it("keeps the sum when a decision writes refundedMinor between the read and the write", async () => {
    // The window the review found: the admin reads 20.00, a case decision writes
    // 30.00, and an assigning write would put 30.00 back to 30.00 and lose the
    // 20.00. The guarded increment matches nothing on the stale value, so the
    // clear re-reads and adds to the fresh one instead.
    // the mark is read inside the transaction too, so the value moves on the
    // second attempt and not on the second call
    let phase = 0;
    tx.orders.findUnique.mockImplementation(async () => ({
      refundedMinor: phase === 0 ? 20_00 : 30_00,
      refundUnattributedAt: new Date(),
    }));
    tx.orders.updateMany.mockImplementation(async () => {
      const result = phase === 0 ? { count: 0 } : { count: 1 };
      phase = 1;
      return result;
    });

    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    // the first attempt was guarded on the stale 20.00 and wrote nothing
    expect(tx.orders.updateMany.mock.calls[0][0].where).toEqual({ id: "order-1", refundedMinor: 20_00 });
    expect(tx.orders.updateMany.mock.calls[0][0].data.refundedMinor).toEqual({ increment: 10_00 });
    // the second is guarded on the fresh 30.00, and the total it reports is the sum
    expect(tx.orders.updateMany.mock.calls[1][0].where).toEqual({ id: "order-1", refundedMinor: 30_00 });
    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 10_00, refundedMinor: 40_00 });
    expect(tx.case_events.create).toHaveBeenCalledTimes(1);
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ note: expect.stringContaining("now 40.00 EGP") }),
    });
  });

  it("retries when Mongo refuses the write as a conflict instead of failing the admin", async () => {
    // On a real replica set the guarded write matches inside the snapshot and the
    // conflict only shows up at commit, as P2034. That is the same race, so it has
    // to take the retry path, not escape as a 500 with Prisma's message.
    db.$transaction
      .mockRejectedValueOnce(Object.assign(new Error("write conflict or a deadlock"), { code: "P2034" }))
      .mockImplementationOnce(async (fn: any) => fn(tx));

    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.case_events.create).toHaveBeenCalledTimes(1);
  });

  it("answers a real failure with a plain sentence, not Prisma's message", async () => {
    db.$transaction.mockRejectedValueOnce(
      Object.assign(new Error("Invalid prisma.orders.updateMany() invocation at /app/src/orders.ts:12"), { code: "P2010" })
    );

    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "Could not clear the refund mark. Nothing was saved, so try again.",
    });
  });

  it("fails the clear when the order row is gone before the mark can be cleared", async () => {
    // The clear's where is a bare id, so its count is the only thing that says the
    // mark actually came off. Here the amount add matches and the clear does not:
    // committing would put the amount on the books with the mark still on the
    // order, which is the queue state this endpoint exists to end, and the next
    // admin to clear it would count the same refund twice.
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});
    tx.orders.updateMany
      .mockResolvedValueOnce({ count: 1 }) // the amount add
      .mockResolvedValueOnce({ count: 0 }); // the mark clear

    const res = await run({ amountMinor: 30_00 });

    // the transaction is rolled back, so nothing is reported as cleared
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "Could not clear the refund mark. Nothing was saved, so try again.",
    });
    expect(res.json).not.toHaveBeenCalledWith(expect.objectContaining({ cleared: true }));
    // and it failed for this reason, not some other write in the transaction
    const [, error] = logged.mock.calls[0] ?? [];
    expect(error?.code).toBe("CASE_ORDER_GONE");
    expect(String(error?.message)).toContain("order-1");
    logged.mockRestore();
  });

  it("refuses the second of two concurrent clears, because the mark is read in the transaction", async () => {
    // Both requests pass the read outside the transaction. The second finds the
    // mark already cleared inside its own transaction, so it neither adds an
    // amount nor writes a second refund_attributed event.
    let reads = 0;
    tx.orders.findUnique.mockImplementation(async () => {
      reads += 1;
      // first clear: the mark is there, 20.00 recorded
      if (reads <= 2) return { refundedMinor: 20_00, refundUnattributedAt: new Date() };
      // second clear: the first one has cleared the mark and recorded 40.00
      return { refundedMinor: 40_00, refundUnattributedAt: null };
    });

    const first = await run({ amountMinor: 20_00 });
    const second = await run({ amountMinor: 20_00 });

    expect(first.status).toHaveBeenCalledWith(200);
    expect(second.status).toHaveBeenCalledWith(409);
    expect(tx.case_events.create).toHaveBeenCalledTimes(1);
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(3); // the amount add, the mark clear, the settled marker
  });

  it("gives up rather than writing over a total that keeps moving", async () => {
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 20_00, refundUnattributedAt: new Date() });
    tx.orders.updateMany.mockResolvedValue({ count: 0 });

    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.case_events.create).not.toHaveBeenCalled();
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(3);
  });

  it("adds on top of what a decision recorded earlier, in sequence", async () => {
    // A decision refunded 30.00 and wrote it; the clear then adds its 10.00 to that
    // 30.00 and the order stands at 40.00, not 10.00.
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundUnattributedAt: new Date() });
    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", refundedMinor: 30_00 },
      data: { refundedMinor: { increment: 10_00 }, updatedAt: expect.any(Date)      },
    });
    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 10_00, refundedMinor: 40_00 });
  });

  it("accepts an amount that brings the order exactly to its total", async () => {
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 70_00, refundUnattributedAt: new Date() });
    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", refundedMinor: 70_00 },
      data: { refundedMinor: { increment: 10_00 }, updatedAt: expect.any(Date)      },
    });
  });

  it("accepts zero, for a refund that belonged to another order on the payment", async () => {
    const res = await run({ amountMinor: 0 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 0, refundedMinor: 0 });
    // nothing is added to the order's total: the only write clears the mark
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: expect.objectContaining({ refundUnattributedAt: null }),
    });
  });

  it("refuses to clear the mark without an amount, so the order cannot be refunded twice", async () => {
    const res = await run({});

    expect(res.status).toHaveBeenCalledWith(400);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an amount that would take the order past its total, and says how much room is left", async () => {
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 70_00, refundUnattributedAt: new Date() });
    const res = await run({ amountMinor: 20_00 });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("10.00 EGP left to refund") })
    );
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the order is not marked, rather than writing an amount nothing asked for", async () => {
    db.orders.findUnique.mockResolvedValue({ id: "order-1", total: 80 });
    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });
});

// The way out of an unattributed refund. The webhook marks every order on a
// payment it cannot place, which puts every case on them on hold; an admin who
// settles it in Stripe clears the mark here, and the amount has to go with it or
// the next decision pays the whole total again.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => {
  const tx = { orders: { update: jest.fn() }, case_events: { create: jest.fn() } };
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
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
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

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1" });
  db.orders.findUnique.mockResolvedValue({ ...marked });
});

describe("clearing an unattributed refund", () => {
  it("clears the mark, records the amount on the order and names the admin who did it", async () => {
    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.update).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { refundUnattributedAt: null, refundedMinor: 30_00, updatedAt: expect.any(Date) },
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
    db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: 20_00 });
    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.update).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { refundUnattributedAt: null, refundedMinor: 30_00, updatedAt: expect.any(Date) },
    });
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: "refund_attributed",
        amountMinor: 10_00,
        note: expect.stringContaining("now 30.00 EGP"),
      }),
    });
  });

  it("accepts an amount that brings the order exactly to its total", async () => {
    db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: 70_00 });
    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.update).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { refundUnattributedAt: null, refundedMinor: 80_00, updatedAt: expect.any(Date) },
    });
  });

  it("accepts zero, for a refund that belonged to another order on the payment", async () => {
    const res = await run({ amountMinor: 0 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.update).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { refundUnattributedAt: null, refundedMinor: 0, updatedAt: expect.any(Date) },
    });
  });

  it("refuses to clear the mark without an amount, so the order cannot be refunded twice", async () => {
    const res = await run({});

    expect(res.status).toHaveBeenCalledWith(400);
    expect(tx.orders.update).not.toHaveBeenCalled();
  });

  it("refuses an amount that would take the order past its total, and says how much room is left", async () => {
    db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: 70_00 });
    const res = await run({ amountMinor: 20_00 });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("At most 10.00 EGP more") })
    );
    expect(tx.orders.update).not.toHaveBeenCalled();
  });

  it("refuses when the order is not marked, rather than writing an amount nothing asked for", async () => {
    db.orders.findUnique.mockResolvedValue({ id: "order-1", total: 80 });
    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.orders.update).not.toHaveBeenCalled();
  });
});

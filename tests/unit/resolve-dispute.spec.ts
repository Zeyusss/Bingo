// The seller is a party to a delivery dispute, so only an admin can decide it.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderOutOfStock: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
}));

import prisma from "@packages/libs/prisma";
import { resolveDeliveryDispute } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const disputed = {
  id: "o1",
  userId: "buyer-1",
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  deliveryDisputedAt: new Date(),
  shop: { sellerId: "seller-1" },
};

const run = async (resolution: any, order: any = disputed) => {
  db.orders.findUnique.mockResolvedValue(order);
  const res = makeRes();
  const next = jest.fn();
  await resolveDeliveryDispute(
    { params: { orderId: "o1" }, body: { resolution }, user: { id: "admin-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
});

describe("resolveDeliveryDispute", () => {
  it("pays the seller when the admin rules the delivery stood", async () => {
    const { res } = await run("delivered");

    expect(db.orders.updateMany.mock.calls[0][0].data).toMatchObject({
      status: "Paid",
      deliveryDisputedAt: null,
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("cancels with a manual refund when the admin rules for the buyer", async () => {
    await run("cancel-refund");

    expect(db.orders.updateMany.mock.calls[0][0].data).toMatchObject({
      status: "Cancelled",
      refundStatus: "manual",
      deliveryDisputedAt: null,
    });
  });

  it("tells both the buyer and the seller", async () => {
    await run("delivered");

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toEqual(["buyer-1", "seller-1"]);
  });

  it("refuses an unknown resolution", async () => {
    const { res } = await run("whatever");
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an order with no open dispute", async () => {
    const { next } = await run("delivered", { ...disputed, deliveryDisputedAt: null });
    expect(next).toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});

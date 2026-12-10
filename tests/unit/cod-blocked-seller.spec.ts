// Cash on delivery had no seller check at all: a blocked or deleted seller's
// products kept selling, and the 7-day auto-confirm paid them in full.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    $transaction: jest.fn(),
    orders: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
      // The read-back that turns the claim into the event's seq.
      findUnique: jest.fn().mockResolvedValue({ stateVersion: 1 }),
    },
    products: { updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    users: { findUnique: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => ({
  revalidateSessionTotal: jest.fn().mockResolvedValue(undefined),
  resolveCartFromDb: jest.fn(),
  PriceChangedError: class PriceChangedError extends Error {},
}));
const completeOrders = jest.fn();
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  completeOrders: (...a: any[]) => completeOrders(...a),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(prisma));
import redis from "@packages/libs/redis";
import { confirmCashOnDelivery } from "../../apps/order-service/src/controllers/order/checkout";

const db = prisma as any;
const cache = redis as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const orderWith = (seller: Record<string, boolean>) => ({
  id: "o1",
  total: 300,
  status: "pending_payment",
  items: [{ productId: "p1", quantity: 2 }],
  shop: { sellerId: "seller-1", sellers: seller },
});

const run = async () => {
  cache.get.mockResolvedValue(
    JSON.stringify({ userId: "user-1", shippingAddressId: "addr-1", cart: [] }),
  );
  const res = makeRes();
  const next = jest.fn();
  await confirmCashOnDelivery(
    { body: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  completeOrders.mockResolvedValue([{ id: "o1" }]);
  process.env.ENABLE_COD = "true";
});

describe("cash on delivery with a blocked or deleted seller", () => {
  it("refuses the order instead of placing it", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: true, isDeleted: false })]);

    const { res } = await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it("cancels the pending orders and gives the stock back", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: false, isDeleted: true })]);

    await run();

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "o1", sessionId: "session-1", userId: "user-1", status: "pending_payment" },
      data: { status: "Cancelled", updatedAt: expect.any(Date),
        stateVersion: { increment: 1 },
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),
      },
    });
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "p1", reservedStock: { gte: 2 } },
      data: { stock: { increment: 2 }, reservedStock: { decrement: 2 } },
    });
  });

  it("places the order when the seller is fine", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: false, isDeleted: false })]);

    const { res } = await run();

    expect(completeOrders).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(201);
  });
});

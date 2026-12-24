// A cash order is placed without any money moving, so a coupon that cannot be
// counted is refused at the door: nothing is charged, and the buyer is asked to
// check out again without the code rather than being charged a total they never
// agreed to.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(), updateMany: jest.fn() },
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
    // releaseCouponClaim reads the claim and then deletes it. Without these the
    // release throws into the route's catch, the 409 still comes back, and the
    // test would be green while the only thing that happened is that the release
    // did not.
    coupon_claims: { findUnique: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => ({
  revalidateSessionTotal: jest.fn().mockResolvedValue(undefined),
  resolveCartFromDb: jest.fn(),
  PriceChangedError: class PriceChangedError extends Error {},
}));
const completeOrders = jest.fn();
class CouponCapReachedError extends Error {
  couponCode = "SAVE10";
  orderId = "o1";
  reason = "cap";
}
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  completeOrders: (...a: any[]) => completeOrders(...a),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError,
}));

import prisma from "@packages/libs/prisma";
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

const run = async () => {
  cache.get.mockResolvedValue(
    JSON.stringify({ userId: "user-1", shippingAddressId: "addr-1", cart: [] }),
  );
  const res = makeRes();
  const next = jest.fn();
  await confirmCashOnDelivery(
    { user: { id: "user-1" }, body: { sessionId: "session-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([
    {
      id: "o1",
      total: 90,
      status: "pending_payment",
      sessionId: "session-1",
      userId: "user-1",
      items: [{ productId: "p1", quantity: 1 }],
      shop: { sellerId: "seller-1", sellers: { isActive: true, banned: false } },
    },
  ]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_claims.findUnique.mockResolvedValue({ couponId: "d1", userId: "user-1" });
  db.coupon_claims.deleteMany.mockResolvedValue({ count: 1 });
  db.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
});

it("refuses the order with a 409 when the coupon can no longer be applied", async () => {
  completeOrders.mockRejectedValue(new CouponCapReachedError("cap"));

  const { res, next } = await run();

  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "This coupon is no longer available. Remove it and check out again.",
    }),
  );
  // The use goes back on this path, asserted on the mock rather than assumed
  // from a green suite: the release is inside a try/catch, so a throw there
  // would still answer 409.
  expect(db.coupon_claims.deleteMany).toHaveBeenCalledWith({
    where: { sessionId: "session-1" },
  });
  expect(cache.del).toHaveBeenCalledWith("payment-session:session-1");
  expect(cache.del).toHaveBeenCalledWith("payment-session-user:user-1");
  // Nothing is confirmed, so nothing is charged and no order is placed.
  expect(db.orders.updateMany).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
});

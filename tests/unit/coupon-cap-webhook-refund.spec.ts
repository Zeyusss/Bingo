// The card path has already taken the money when the coupon turns out to be
// unusable. Charging the full price instead would be a total the buyer never
// agreed to, so the session is refunded and closed, and the buyer is told why.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
    products: { updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(1),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
  },
}));

const completeOrders = jest.fn();
const handlePaidOrderCannotComplete = jest.fn();
const tellBuyerAboutTheRefund = jest.fn();
class OutOfStockError extends Error {}
class CouponCapReachedError extends Error {
  constructor(public couponCode: string, public orderId: string, public reason: "cap" | "per-user") {
    super("coupon cap reached");
  }
}
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), success: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  handlePaidOrderCannotComplete: (...a: any[]) => handlePaidOrderCannotComplete(...a),
  tellBuyerAboutTheRefund: (...a: any[]) => tellBuyerAboutTheRefund(...a),
  OutOfStockError,
  CouponCapReachedError,
}));

const processRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { stripe } from "../../apps/order-service/src/controllers/order/shared";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;
const cache = redis as any;
const webhooks = (stripe as any).webhooks;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const run = async () => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_1",
    type: "payment_intent.succeeded",
    data: { object: { id: "pi_1", metadata: { sessionId: "session-1", userId: "user-1" } } },
  });
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.orders.findMany.mockResolvedValue([
    { id: "o1", status: "pending_payment", total: 90, items: [] },
  ]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Zeyad", email: "z@example.com" });
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  processRefund.mockResolvedValue({ refunded: true, message: "refunded" });
});

it("refunds the paid session instead of completing it at the full price", async () => {
  completeOrders.mockRejectedValue(new CouponCapReachedError("SAVE10", "o1", "cap"));

  const { res } = await run();

  expect(handlePaidOrderCannotComplete).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: "coupon-unavailable",
      couponCode: "SAVE10",
      sessionId: "session-1",
      paymentReference: "pi_1",
      userId: "user-1",
    }),
  );
  // Answered 200 so the provider stops redelivering an event this run settled.
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledWith({ received: true });
});

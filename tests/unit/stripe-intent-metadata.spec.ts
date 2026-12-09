// A succeeded PaymentIntent whose metadata is missing the checkout session or
// the buyer must never reach a Prisma query: an undefined filter value is
// dropped from the where clause, which would turn "this session's pending
// orders" into "every pending order in the platform".
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
  },
}));

const completeOrders = jest.fn();
const handlePaidOrderCannotComplete = jest.fn();
class OutOfStockError extends Error {}
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  handlePaidOrderCannotComplete: (...a: any[]) => handlePaidOrderCannotComplete(...a),
  OutOfStockError,
  CouponCapReachedError: class CouponCapReachedError extends Error {},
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

const intentEvent = (metadata: Record<string, string>) => ({
  id: "evt_1",
  type: "payment_intent.succeeded",
  data: { object: { id: "pi_1", metadata } },
});

const run = async (metadata: Record<string, string>) => {
  webhooks.constructEvent.mockReturnValue(intentEvent(metadata));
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
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
});

describe("payment_intent.succeeded metadata guard", () => {
  it("touches no order when the intent has no sessionId", async () => {
    const { res } = await run({ userId: "user-1" });

    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(db.orders.findFirst).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("touches no order when the intent has no userId", async () => {
    const { res } = await run({ sessionId: "session-1" });

    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("flags the payment for reconciliation and stops Stripe retrying", async () => {
    await run({});

    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "needs-reconciliation", "EX", 86400);
    expect(db.notifications.create).toHaveBeenCalled();
    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.receiverId).toBe("admin-1");
    expect(notice.message).toContain("pi_1");
  });

  it("still processes a normal intent with both values", async () => {
    // No completable orders; the session-wide read answers the order the branch then
    // decides about, which already holds this intent.
    db.orders.findMany.mockImplementation(async (args: any) =>
      args?.where?.sessionId && !args.where.status
        ? [{ id: "o1", paymentIntentId: "pi_1", status: "Paid", refundStatus: null }]
        : [],
    );
    db.users.findUnique.mockResolvedValue({ id: "user-1" });

    const { res } = await run({ sessionId: "session-1", userId: "user-1" });

    expect(db.orders.findMany).toHaveBeenCalledWith({
      where: { sessionId: "session-1", status: { in: ["pending_payment", "abandoned"] } },
      include: {
        items: true,
        shop: {
          select: {
            sellerId: true,
            sellers: { select: { isBlocked: true, isDeleted: true } },
          },
        },
      },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });
});


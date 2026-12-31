// A succeeded PaymentIntent whose metadata is missing the checkout session or
// the buyer must never reach a Prisma query: an undefined filter value is
// dropped from the where clause, which would turn "this session's pending
// orders" into "every pending order in the platform".
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  // The reconciliation queue reads its own key and writes its own record, so a mock that stops at
  // get/set makes `cache.hget(...)` a call on undefined - a TypeError the queue's read guard turns
  // into a refusal, which the handler hands on. The record is not what these cases are about; the
  // guard in front of the order reads is. Answer the read with "no record yet" and let the write land.
  default: {
    get: jest.fn(),
    del: jest.fn(),
    set: jest.fn(),
    eval: jest.fn().mockResolvedValue(1),
    ttl: jest.fn().mockResolvedValue(58),
    hget: jest.fn().mockResolvedValue(null),
    hset: jest.fn().mockResolvedValue(1),
  },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
    // The completion path asks whether the session has reservation rows at all before it treats a
    // short balance as short. This suite is about the guard in front of that path, so the arm below
    // answers "no rows" - the pre-table session that completes the way it always did - and the one
    // case that reaches completion says so rather than leaving the mock undefined.
    stock_reservations: { count: jest.fn(), findMany: jest.fn() },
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

  // Row 4236. The guard above required the metadata and never the intent's own id, so a signed event
  // carrying metadata and no id completed the session's orders as Paid with `paymentIntentId: null`:
  // money recorded as received with nothing saying which payment received it. The two cases below are
  // the pair the row asks for, and the second one is the one that matters - a case asserting only the
  // happy path would be green on the arm this cut did not change.
  it("refuses a paid event whose object carries no id, and moves nothing", async () => {
    webhooks.constructEvent.mockReturnValue({
      id: "evt_9",
      type: "payment_intent.succeeded",
      data: { object: { metadata: { sessionId: "session-1", userId: "user-1" } } },
    });
    const res = makeRes();
    await createOrder(
      { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
      res,
      jest.fn(),
    );

    // Nothing was read and nothing was completed: the money is the provider's and no order moved.
    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
    // Acknowledged, so Stripe stops retrying, and flagged where a person will look.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_9", "needs-reconciliation", "EX", 86400);
    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.title).toBe("Paid intent with no id");
    expect(notice.message).toContain("evt_9");
    // A payment with no id cannot name itself, so the sentence must not read "Payment undefined".
    expect(notice.message).not.toContain("undefined");
  });

  it("still marks and stores the payment id on a body that carries one", async () => {
    const pending = {
      id: "o1",
      sessionId: "session-1",
      status: "pending_payment",
      paymentIntentId: null,
      refundStatus: null,
      total: 251,
      items: [],
      shop: null,
    };
    db.orders.findMany.mockResolvedValue([pending]);
    db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Nour", email: "nour@example.com" });
    db.stock_reservations.count.mockResolvedValue(0);
    db.stock_reservations.findMany.mockResolvedValue([]);
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    completeOrders.mockImplementation(async (candidates: any[]) => candidates ?? []);

    const { res } = await run({ sessionId: "session-1", userId: "user-1" });

    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [, , update] = completeOrders.mock.calls[0];
    expect(update).toEqual(expect.objectContaining({ status: "Paid", paymentIntentId: "pi_1" }));
    expect(res.status).toHaveBeenCalledWith(200);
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


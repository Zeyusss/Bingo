// The card payment webhook when stock runs out after the customer paid.
const constructEvent = jest.fn();

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent };
  };
}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    orders: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    products: { findMany: jest.fn(), updateMany: jest.fn() },
    cart_items: { deleteMany: jest.fn() },
    productAnalytics: { upsert: jest.fn() },
    userAnalytics: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    shops: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
  },
}));

jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import { sendEmail } from "@packages/mail";
import { createOrder } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const cache = redis as any;

const order = {
  id: "order-1",
  shopId: "shop-1",
  sessionId: "session-1",
  userId: "user-1",
  total: 200,
  discountAmount: 0,
  couponCode: null,
  shippingAddressSnapshot: null,
  items: [{ productId: "product-1", quantity: 2, price: 100, selectedOptions: {} }],
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const run = async () => {
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: "{}" } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  constructEvent.mockReturnValue({
    id: "evt_1",
    type: "payment_intent.succeeded",
    data: {
      object: { id: "pi_1", metadata: { sessionId: "session-1", userId: "user-1" } },
    },
  });
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.orders.findMany.mockResolvedValue([order]);
  db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Zeyad", email: "z@example.com" });
  db.$transaction.mockImplementation((work: any) => work(db));
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.products.findMany.mockResolvedValue([{ id: "product-1", title: "Mug" }]);
  db.productAnalytics.upsert.mockResolvedValue({});
  db.userAnalytics.findUnique.mockResolvedValue(null);
  db.userAnalytics.create.mockResolvedValue({});
  db.shops.findMany.mockResolvedValue([]);
  db.users.findFirst.mockResolvedValue(null);
  db.notifications.create.mockResolvedValue({});
});

describe("payment_intent.succeeded webhook", () => {
  it("marks the order paid and takes stock in one transaction", async () => {
    const { res } = await run();

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: { in: ["pending_payment"] } },
      data: { status: "Paid", paymentIntentId: "pi_1" },
    });
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", reservedStock: { gte: 2 } },
      data: { reservedStock: { decrement: 2 }, totalSales: { increment: 2 } },
    });
    expect(db.cart_items.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user-1", productId: { in: ["product-1"] } },
    });
    expect(sendEmail).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("answers 500 and leaves the event unprocessed when no order exists at all", async () => {
    db.orders.findMany.mockResolvedValue([]);
    db.orders.findFirst.mockResolvedValue(null);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(500);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("acknowledges a duplicate when the session's orders were already handled", async () => {
    db.orders.findMany.mockResolvedValue([]);
    db.orders.findFirst.mockResolvedValue({ id: "order-1", paymentIntentId: "pi_1" });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);
  });

  it("flags a second paid intent for reconciliation instead of marking it processed", async () => {
    db.orders.findMany.mockResolvedValue([]);
    db.orders.findFirst.mockResolvedValue({ id: "order-1", paymentIntentId: "pi_other" });
    db.users.findFirst = db.users.findFirst || jest.fn();
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    db.notifications = db.notifications || { create: jest.fn() };

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "needs-reconciliation", "EX", 86400);
    expect(db.notifications.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ receiverId: "admin-1" }),
      }),
    );
  });

  it("answers 500 and leaves the event unprocessed when the user is gone", async () => {
    db.users.findUnique.mockResolvedValue(null);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(500);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("changes nothing and sends no email when stock ran out", async () => {
    db.products.updateMany.mockResolvedValue({ count: 0 });
    // a real transaction would roll back, the mock just rethrows
    const { res, next } = await run();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.productAnalytics.upsert).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(next).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);
  });

  it("skips an order that was already claimed by another request", async () => {
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await run();

    expect(db.products.updateMany).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

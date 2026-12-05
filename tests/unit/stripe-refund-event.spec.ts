// A refund made in the Stripe dashboard moved real money and left the order
// saying Paid, so the shipping guard let the goods out. These checks pin what
// the event does to the order and who is told.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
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

const run = async (charge: Record<string, any>, type = "charge.refunded") => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_r1",
    type,
    data: { object: charge },
  });
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    next,
  );
  return { res };
};

const order = {
  id: "o1",
  total: 250,
  status: "Paid",
  refundStatus: null,
  shop: { sellerId: "seller-1" },
};

beforeEach(() => {
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.orders.findMany.mockResolvedValue([order]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  db.notifications.create.mockResolvedValue({});
});

describe("charge.refunded", () => {
  it("marks the order refunded when the whole payment came back", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: {
        paymentIntentId: "pi_1",
        AND: [{
          OR: [
            { refundStatus: { notIn: ["refunded", "disputed"] } },
            { refundStatus: { isSet: false } },
          ],
        }],
      },
      data: { refundStatus: "refunded", updatedAt: expect.any(Date) },
    });
  });

  it("leaves the order alone and asks a person when the refund is partial", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    const message = db.notifications.create.mock.calls.map((c: any) => c[0].data.message).join(" ");
    expect(message).toContain("less than the orders cover");
  });

  it("tells the seller and an admin", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toContain("seller-1");
    expect(receivers).toContain("admin-1");
  });

  it("never overwrites a disputed order's state", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const where = JSON.stringify(db.orders.updateMany.mock.calls[0][0].where);
    expect(where).toContain('"disputed"');
  });

  it("flags a refund it cannot attribute instead of dropping it", async () => {
    db.orders.findMany.mockResolvedValue([]);
    await run({ id: "ch_1", payment_intent: "pi_nobody", amount_refunded: 25000, currency: "egp" });

    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "needs-reconciliation", "EX", 86400);
  });

  it("flags a charge with no payment intent", async () => {
    await run({ id: "ch_1", payment_intent: null, amount_refunded: 25000, currency: "egp" });

    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "needs-reconciliation", "EX", 86400);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("counts several shops' orders against the whole payment", async () => {
    // 100 + 150 on one intent, 250 refunded: both orders are covered.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 100 },
      { ...order, id: "o2", total: 150, shop: { sellerId: "seller-2" } },
    ]);
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    expect(db.orders.updateMany).toHaveBeenCalledTimes(1);
  });

  it("does not call a multi-shop payment refunded when only one order's worth came back", async () => {
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 100 },
      { ...order, id: "o2", total: 150, shop: { sellerId: "seller-2" } },
    ]);
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 10000, currency: "egp" });

    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});

// A decline and a cancelled intent were acked and dropped: nothing recorded why
// a checkout died. They still must not change an order, because the sweep owns
// abandonment and checks intent liveness this handler cannot see.
describe("payment_intent.payment_failed and payment_intent.canceled", () => {
  const intent = {
    id: "pi_1",
    metadata: { sessionId: "sess-1", userId: "u1" },
    last_payment_error: { code: "card_declined", message: "Your card was declined." },
    cancellation_reason: "abandoned",
  };

  it("records a declined payment without touching the order", async () => {
    const { res } = await run(intent, "payment_intent.payment_failed");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "processed", "EX", 86400);
  });

  it("says how many of the session's orders are still waiting", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", status: "pending_payment" },
      { id: "o2", status: "abandoned" },
    ]);
    await run(intent, "payment_intent.payment_failed");

    const logged = (require("../../apps/order-service/src/controllers/order/shared").logger.warning as jest.Mock)
      .mock.calls.map((c: any) => String(c[0]))
      .join(" ");
    expect(logged).toContain("1 order(s) still waiting");
    expect(logged).toContain("card_declined");
  });

  it("leaves a cancelled intent's orders to the sweep", async () => {
    db.orders.findMany.mockResolvedValue([{ id: "o1", status: "pending_payment" }]);
    const { res } = await run(intent, "payment_intent.canceled");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "processed", "EX", 86400);
  });
});

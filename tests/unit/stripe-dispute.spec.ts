// A chargeback used to be acknowledged and forgotten: the shipping guard only
// looks at refundStatus, so the goods shipped while the money was pulled back.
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
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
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

const run = async (type: string, dispute: Record<string, any>) => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_d1",
    type,
    data: { object: dispute },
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
});

// An order already refunded on this payment keeps that state, and so does one
// whose refund is still owed, or one a case lane has decided ("manual_pending",
// which its settle route needs to still find): a dispute must not overwrite a
// refund that has not happened yet, or the buyer never gets paid back. Null and
// absent are accepted too: Prisma on Mongo does not match `not`/`notIn` against
// an absent field.
const NOT_REFUNDED_OR_OWED = {
  OR: [
    { refundStatus: { notIn: ["refunded", "pending", "manual", "manual_pending"] } },
    { refundStatus: { isSet: false } },
  ],
};

describe("charge.dispute.created", () => {
  it("blocks shipping by marking the orders disputed", async () => {
    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { paymentIntentId: "pi_1", AND: [NOT_REFUNDED_OR_OWED] },
      data: { refundStatus: "disputed", updatedAt: expect.any(Date) },
    });
  });

  it("does not mark an order that was already refunded as disputed", async () => {
    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });

    const where = db.orders.updateMany.mock.calls[0][0].where;
    expect(JSON.stringify(where)).toContain('"refundStatus":{"notIn":["refunded","pending","manual","manual_pending"]}');
    expect(JSON.stringify(where)).toContain('"refundStatus":{"isSet":false}');
  });

  it("does not overwrite a refund the buyer is still owed", async () => {
    // Cancelled with refundStatus "pending": the money has not gone back yet.
    // Marking it disputed would drop that, and a won dispute clears the flag, so
    // the refund would never happen.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Cancelled", refundStatus: "pending" }]);
    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });
    const where = JSON.stringify(db.orders.updateMany.mock.calls[0][0].where);
    expect(where).toContain('"pending"');
    expect(where).toContain('"manual"');
  });

  it("tells the seller and an admin", async () => {
    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toContain("seller-1");
    expect(receivers).toContain("admin-1");
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback opened");
  });

  it("the opened notice counts only the orders it blocked, not a refunded one", async () => {
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 250, refundStatus: null },
      { ...order, id: "o2", total: 100, refundStatus: "refunded" },
    ]);
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 35000,
      currency: "egp",
    });

    const message = db.notifications.create.mock.calls[0][0].data.message as string;
    expect(message).toContain("1 order(s) worth 250.00 EGP");
    expect(message).not.toContain("worth 350.00");
  });

  it("does not overwrite the state a case lane decided", async () => {
    // A case decided "manual_pending" holds the order until a person settles it,
    // and the case's settle route writes where refundStatus is still
    // "manual_pending". A dispute that stamped the order "disputed" would make
    // that settle write match nothing, so the case could record nothing.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", status: "decided", refundStatus: "manual_pending" },
    ]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });

    const where = db.orders.updateMany.mock.calls[0][0].where;
    expect(JSON.stringify(where)).toContain(
      '"notIn":["refunded","pending","manual","manual_pending"]',
    );
  });

  it("the opened notice does not count an order a case lane holds", async () => {
    // The order is skipped by the stamp above, so it is not blocked by this
    // event and its total does not belong in the notice.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 250, refundStatus: null },
      { ...order, id: "o2", total: 100, status: "decided", refundStatus: "manual_pending" },
    ]);
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 35000,
      currency: "egp",
    });

    const message = db.notifications.create.mock.calls[0][0].data.message as string;
    expect(message).toContain("1 order(s) worth 250.00 EGP");
  });

  it("flags a dispute that matches no order for reconciliation", async () => {
    db.orders.findMany.mockResolvedValue([]);

    await run("charge.dispute.created", { id: "dp_1", payment_intent: "pi_9", amount: 100 });

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_d1", "needs-reconciliation", "EX", 86400);
  });

  it("flags a dispute with no payment intent", async () => {
    await run("charge.dispute.created", { id: "dp_1", amount: 100 });

    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_d1", "needs-reconciliation", "EX", 86400);
  });
});

describe("charge.dispute.closed", () => {
  it("unblocks shipping when the dispute is won", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "won",
      amount: 25000,
    });

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { paymentIntentId: "pi_1", refundStatus: "disputed" },
      data: { refundStatus: null, updatedAt: expect.any(Date) },
    });
  });

  it("keeps the order blocked when the dispute is lost", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
    });

    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("disputed");
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback lost");
  });

  it("unblocks shipping when an inquiry closes as warning_closed", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "warning_closed",
      amount: 25000,
    });

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { paymentIntentId: "pi_1", refundStatus: "disputed" },
      data: { refundStatus: null, updatedAt: expect.any(Date) },
    });
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback won");
  });

  it("unblocks shipping when the dispute closes as prevented", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "prevented",
      amount: 25000,
    });

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { paymentIntentId: "pi_1", refundStatus: "disputed" },
      data: { refundStatus: null, updatedAt: expect.any(Date) },
    });
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback won");
  });

  it("keeps the order blocked for an unknown closed status", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "something_new",
      amount: 25000,
    });

    expect(db.orders.updateMany.mock.calls[0][0].where).toEqual({ paymentIntentId: "pi_1", AND: [NOT_REFUNDED_OR_OWED] });
    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("disputed");
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback closed");
  });
});

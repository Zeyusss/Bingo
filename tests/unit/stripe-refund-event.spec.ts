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
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  commitReservation: jest.fn(),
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
import { releaseReservation } from "../../apps/order-service/src/utils/stock-reservation";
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
  userId: "u1",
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
      // refundedMinor is what a case decision caps itself at. This is the only
      // refund path no job revisits, so a missing amount here would let a case
      // pay the buyer the whole order again.
      data: { refundStatus: "refunded", refundedMinor: 250_00, updatedAt: expect.any(Date) },
    });
  });

  it("leaves the order alone and asks a person when the refund is partial", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    // No order is marked refunded: the write that happens is the unattributed
    // mark, which says the money moved without saying whose it was.
    const writes = db.orders.updateMany.mock.calls.map((c: any) => c[0].data);
    expect(writes.every((data: any) => data.refundStatus === undefined)).toBe(true);
    const message = db.notifications.create.mock.calls.map((c: any) => c[0].data.message).join(" ");
    // The notice says where the money was recorded. "No order was marked, check
    // in Stripe" would send a person looking for something the code already knew.
    expect(message).toContain("recorded on order o1");
    expect(message).toContain("a case can still refund the rest");
  });

  it("records a partial refund on the only order of the payment, without marking it unknown", async () => {
    // One order on a payment is attributable without guessing. Marking it would
    // block the case's next decision on the order it just refunded.
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    const writes = db.orders.updateMany.mock.calls.map((c: any) => c[0]);
    expect(writes).toEqual([
      { where: { id: "o1" }, data: { refundedMinor: 1000, updatedAt: expect.any(Date) } },
    ]);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(false);
  });

  it("attributes a partial refund that names its order, on a payment covering several", async () => {
    // processRefund stamps metadata.orderId on every refund it creates, so our own
    // partial refunds come back attributable even on a multi-order payment.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 400 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    await run({
      id: "ch_1",
      payment_intent: "pi_1",
      amount_refunded: 30000,
      currency: "egp",
      refunds: { data: [{ id: "re_1", metadata: { orderId: "o2" } }] },
    });

    const writes = db.orders.updateMany.mock.calls.map((c: any) => c[0]);
    expect(writes).toEqual([
      { where: { id: "o2" }, data: { refundedMinor: 30000, updatedAt: expect.any(Date) } },
    ]);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(false);
  });

  it("marks the orders when a partial refund cannot be attributed to one of them", async () => {
    // Several orders on the payment and no refund names one: guessing would mark
    // the wrong order, so they are marked as unattributable instead.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 400 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 30000, currency: "egp" });

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { paymentIntentId: "pi_1", isDeleted: false },
      data: { refundUnattributedAt: expect.any(Date), updatedAt: expect.any(Date) },
    });
    const message = db.notifications.create.mock.calls.map((c: any) => c[0].data.message).join(" ");
    // This is the one a person has to act on: the money is placed nowhere, every
    // case on the payment is on hold, and the way out is the admin clear.
    expect(message).toContain("Nothing says which order it belonged to");
    expect(message).toContain("clear the mark from the case");
  });

  it("tells the seller and an admin", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toContain("seller-1");
    expect(receivers).toContain("admin-1");
  });

  it("tells the buyer their money went back", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const notices = db.notifications.create.mock.calls.map((c: any) => c[0].data);
    const buyer = notices.find((n: any) => n.receiverId === "u1");
    expect(buyer).toBeTruthy();
    expect(buyer.title).toBe("Your payment was refunded");
    expect(buyer.message).toContain("250.00");
    expect(buyer.redirect_link).toBe("/order/o1");
  });

  it("does not repeat the notice for a second event on a charge already recorded", async () => {
    // The order is already refundStatus "refunded", so this event changes
    // nothing; a notice reading "0 order(s) are marked refunded" would look
    // like a refund nobody acted on.
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    expect(db.notifications.create).not.toHaveBeenCalled();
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

    const writes = db.orders.updateMany.mock.calls.map((c: any) => c[0].data);
    expect(writes.every((data: any) => data.refundStatus === undefined)).toBe(true);
    expect(writes[0].refundUnattributedAt).toEqual(expect.any(Date));
  });
});

// A declined attempt and a canceled intent are not the same thing. Canceled is
// final, so the orders behind it are closed and their stock goes back now.
// Declined is not: the same intent can be paid on a retry, so the failure is
// recorded and the lifecycle sweep keeps ownership of closing the order.
describe("payment_intent.payment_failed and payment_intent.canceled", () => {
  const intent = {
    id: "pi_1",
    metadata: { sessionId: "sess-1", userId: "u1" },
    last_payment_error: { code: "card_declined", message: "Your card was declined." },
    cancellation_reason: "abandoned",
  };

  it("records a declined payment on the orders still waiting", async () => {
    db.orders.updateMany.mockResolvedValue({ count: 2 });
    const { res } = await run(intent, "payment_intent.payment_failed");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { sessionId: "sess-1", status: "pending_payment", isDeleted: false },
      data: {
        lastPaymentError: "card_declined: Your card was declined.",
        paymentFailureCount: { increment: 1 },
      },
    });
    // Nothing is cancelled and no stock is released: the intent can be paid.
    const data = JSON.stringify(db.orders.updateMany.mock.calls.map((c: any) => c[0].data));
    expect(data).not.toContain("Cancelled");
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "processed", "EX", 86400);
  });

  it("cancels the orders of a canceled intent and gives their stock back", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", items: [{ productId: "p1", quantity: 2 }] },
      { id: "o2", items: [{ productId: "p2", quantity: 1 }] },
    ]);
    const { res } = await run(intent, "payment_intent.canceled");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "o1", status: "pending_payment" },
      data: { status: "Cancelled" },
    });
    expect(releaseReservation).toHaveBeenCalledWith({
      sessionId: "sess-1",
      items: [
        { productId: "p1", quantity: 2 },
        { productId: "p2", quantity: 1 },
      ],
      reason: expect.stringContaining("canceled"),
    });
  });

  it("releases nothing when a repeated delivery finds the orders already closed", async () => {
    db.orders.findMany.mockResolvedValue([{ id: "o1", items: [{ productId: "p1", quantity: 2 }] }]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run(intent, "payment_intent.canceled");

    expect(releaseReservation).not.toHaveBeenCalled();
  });
});

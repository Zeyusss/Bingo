// A paid order whose stock was released before the money landed (row 205).
//
// The webhook deliberately leaves that order alone: no completion, no refund,
// a stamp and one admin notification. The buyer had paid and heard nothing at
// all - the stamp is on a row they cannot see, and the admin notice is not
// theirs. The refund path next door has always told them. This pins the message
// to the same branch that writes the stamp, so the two cannot drift apart.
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
    stock_reservations: { count: jest.fn(), findMany: jest.fn() },
  },
}));

const completeOrders = jest.fn();
const handlePaidOrderCannotComplete = jest.fn();
const tellBuyerAboutTheRefund = jest.fn();
const tellBuyerThePaymentIsBeingConfirmed = jest.fn();
class OutOfStockError extends Error {}
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), success: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  handlePaidOrderCannotComplete: (...a: any[]) => handlePaidOrderCannotComplete(...a),
  tellBuyerAboutTheRefund: (...a: any[]) => tellBuyerAboutTheRefund(...a),
  tellBuyerThePaymentIsBeingConfirmed: (...a: any[]) =>
    tellBuyerThePaymentIsBeingConfirmed(...a),
  OutOfStockError,
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn().mockResolvedValue({ refunded: true, message: "refunded" }),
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

// Two units bought, none held: the sweep gave them back before the money
// arrived, so the order is stranded and a person decides what happens to it.
const stranded = {
  id: "o3",
  status: "abandoned",
  total: 75,
  paymentMethod: null,
  items: [{ productId: "p1", quantity: 2 }],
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
  db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Zeyad", email: "z@example.com" });
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.stock_reservations.count.mockResolvedValue(1);
  db.stock_reservations.findMany.mockResolvedValue([]);
  db.notifications.create.mockResolvedValue({});
});

describe("a paid order whose stock was released", () => {
  it("tells the buyer the payment went through and the order is being confirmed", async () => {
    db.orders.findMany.mockResolvedValue([stranded]);

    await run();

    expect(tellBuyerThePaymentIsBeingConfirmed).toHaveBeenCalledTimes(1);
    expect(tellBuyerThePaymentIsBeingConfirmed).toHaveBeenCalledWith({
      userId: "user-1",
      orderIds: ["o3"],
      amount: 75,
    });
  });

  it("does not dress the flagged path up as a refund or a cancellation", async () => {
    db.orders.findMany.mockResolvedValue([stranded]);

    await run();

    // The refund path is for goods that are not there. This one leaves the
    // order alone on purpose, so its notice must not borrow that wording.
    expect(tellBuyerAboutTheRefund).not.toHaveBeenCalled();
  });

  it("names only the orders it actually stamped", async () => {
    // A second order that left its status between the read and the write is
    // not this branch's to speak about: it is in the admin notice, with a log
    // line saying why, but the buyer is not told about an order someone else
    // moved.
    const movedOn = { ...stranded, id: "o4", total: 25 };
    db.orders.findMany.mockResolvedValue([stranded, movedOn]);
    db.orders.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await run();

    expect(tellBuyerThePaymentIsBeingConfirmed).toHaveBeenCalledWith({
      userId: "user-1",
      orderIds: ["o3"],
      amount: 75,
    });
  });

  it("says nothing when nothing was stamped", async () => {
    db.orders.findMany.mockResolvedValue([stranded]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run();

    expect(tellBuyerThePaymentIsBeingConfirmed).not.toHaveBeenCalled();
  });

  it("still answers Stripe 200 when the buyer's message fails", async () => {
    db.orders.findMany.mockResolvedValue([stranded]);
    tellBuyerThePaymentIsBeingConfirmed.mockRejectedValueOnce(new Error("smtp down"));

    const { res, next } = await run();

    // The message is a courtesy on top of a decision a person has to make; a
    // mail server being down must not turn a settled webhook into a retry.
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

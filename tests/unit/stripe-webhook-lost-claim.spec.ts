// The card payment webhook when an order loses its claim after the pre-split.
//
// The pre-split decides which orders can be completed; completeOrders then claims
// each of them inside one transaction and skips any whose claim matches 0 rows
// ("already handled, skipping"). Until this was fixed, the webhook answered that
// skip with a 200: the session keys were deleted, the event was marked processed
// and Stripe was told the payment was handled, while the order stayed in the
// status it was read in with no stamp, no name and no queue. No redelivery ever
// revisited it, because the event was already processed.
//
// A lost claim is not always a lost order, so the state the order is in now
// decides what happens: still waiting for payment is the race this exists for,
// Paid is a replay, Cancelled is money taken for an order that will not be
// fulfilled. These tests pin all three.
const constructEvent = jest.fn();

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent };
  };
}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), ttl: jest.fn().mockResolvedValue(58) },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    orders: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    products: { findMany: jest.fn(), updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
    discount_codes: { findUnique: jest.fn(), updateMany: jest.fn() },
    coupon_redemptions: { count: jest.fn(), create: jest.fn() },
    productAnalytics: { upsert: jest.fn() },
    userAnalytics: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    shops: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
  },
}));

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn().mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." }),
  refundAlreadyIssued: jest.fn().mockResolvedValue(true),
}));

jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import { createOrder } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const cache = redis as any;

// One order of two units, waiting for the payment that has just landed.
const sessionOrder = {
  id: "order-1",
  shopId: "shop-1",
  sessionId: "session-1",
  status: "pending_payment",
  userId: "user-1",
  total: 200,
  discountAmount: 0,
  couponCode: null,
  shippingAddressSnapshot: null,
  paymentMethod: null,
  items: [{ productId: "product-1", quantity: 2, price: 100, selectedOptions: {} }],
};

const claimValue = () => expect.stringMatching(/^\{"at":\d+\}$/);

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

// The session read answers with the order the pre-split will count completable;
// the state read - the one that asks by id after the claim was lost - answers
// with whatever state the order is in by then.
const ordersRead = (stateAfterTheClaim: string) => {
  db.orders.findMany.mockImplementation(async (args: any) => {
    if (args?.where?.id?.in) return [{ id: "order-1", status: stateAfterTheClaim }];
    if (args?.where?.sessionId) return [sessionOrder];
    return [];
  });
};

const noticeWithTitle = (title: string) =>
  db.notifications.create.mock.calls
    .map((call: any[]) => call[0]?.data)
    .find((data: any) => data?.title === title);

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
  db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Zeyad", email: "z@example.com" });
  db.orders.findFirst.mockResolvedValue(null);
  db.$transaction.mockImplementation((work: any) => work(db));
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.discount_codes.findUnique.mockResolvedValue(null);
  db.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_redemptions.count.mockResolvedValue(0);
  db.coupon_redemptions.create.mockResolvedValue({ id: "redemption-1" });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.products.findMany.mockResolvedValue([{ id: "product-1", title: "Mug" }]);
  db.productAnalytics.upsert.mockResolvedValue({});
  db.userAnalytics.findUnique.mockResolvedValue(null);
  db.userAnalytics.create.mockResolvedValue({});
  db.shops.findMany.mockResolvedValue([]);
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  db.notifications.create.mockResolvedValue({});
});

describe("a payment whose order lost its claim after the pre-split", () => {
  it("names an order that was cancelled while the payment was in flight", async () => {
    ordersRead("Cancelled");
    // The claim inside completeOrders matched nothing: the order moved between
    // the pre-split read and the transaction.
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    // The event is settled, so no redelivery revisits it - which is exactly why
    // the notice is the only thing that can still reach a person.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);

    const notice = noticeWithTitle("Paid order was cancelled before it completed");
    expect(notice).toBeDefined();
    expect(notice.message).toContain("order-1");
    expect(notice.receiverId).toBe("admin-1");

    // No reconciliation stamp: the order is cancelled, so "waiting to be
    // completed" would describe a decision nobody has to make any more.
    for (const call of db.orders.updateMany.mock.calls) {
      expect(call[0]?.data?.needsReconciliationAt).toBeUndefined();
    }
  });

  it("flags an order that is still waiting for payment when its claim was lost", async () => {
    ordersRead("pending_payment");
    db.orders.updateMany
      // the claim inside completeOrders
      .mockResolvedValueOnce({ count: 0 })
      // the reconciliation stamp, which is claimed on the status just read
      .mockResolvedValue({ count: 1 });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    const stamp = db.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.needsReconciliationAt,
    );
    expect(stamp?.[0]?.where).toEqual({ id: "order-1", status: "pending_payment" });

    const notice = noticeWithTitle(
      "Paid order needs reconciliation: its stock was already released",
    );
    expect(notice).toBeDefined();
    expect(notice.message).toContain("order-1");
  });

  it("says nothing when the claim was lost to a replay that already completed it", async () => {
    // Another delivery, or another path, completed this order first. That is not
    // a dropped order, and flagging it would raise a reconciliation alert on
    // every redelivered event.
    ordersRead("Paid");
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);
    expect(db.notifications.create).not.toHaveBeenCalled();
    // The claim was the only write: no stamp was attempted.
    // No stamp was attempted: the only writes are the claim itself and the
    // notify marker completeOrders always writes.
    for (const call of db.orders.updateMany.mock.calls) {
      expect(call[0]?.data?.needsReconciliationAt).toBeUndefined();
    }
  });
});

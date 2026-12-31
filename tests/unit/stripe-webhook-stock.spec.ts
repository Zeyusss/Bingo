// The card payment webhook when stock runs out after the customer paid.
import { asTransactionHandle, transactionView } from "../helpers/interactive-transaction-fixture";

const constructEvent = jest.fn();

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent };
  };
}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  // The reconciliation queue reads its own key and writes its own record: without hget/hset the
  // record throws on its first read and the handler hands the error on, which is a fact about this
  // mock rather than about the branch the case is testing. "No record yet" is the honest default.
  default: {
    get: jest.fn(),
    del: jest.fn(),
    eval: jest.fn().mockResolvedValue(1),
    set: jest.fn(),
    ttl: jest.fn().mockResolvedValue(58),
    hget: jest.fn().mockResolvedValue(null),
    hset: jest.fn().mockResolvedValue(1),
  },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    // The version write answers with a row carrying the version it lands on. An empty `{ value: {} }`
    // is a row with no version - the state the write exists to remove - and it was a passing reply
    // until the writer started reading the number out of it.
    $runCommandRaw: async () => ({ value: { stateVersion: 1 } }),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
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
    coupon_redemptions: { count: jest.fn(), create: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
    productAnalytics: { upsert: jest.fn() },
    userAnalytics: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    shops: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    // The redelivery path reads this before it touches the provider: a row here
    // owns the session's money.
    refund_obligations: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "ob1" }),
    },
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
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import { sendEmail } from "@packages/mail";
import { createOrder } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const cache = redis as any;

const order = {
  id: "order-1",
  shopId: "shop-1",
  sessionId: "session-1",
  status: "pending_payment",
  userId: "user-1",
  total: 200,
  discountAmount: 0,
  couponCode: null,
  shippingAddressSnapshot: null,
  items: [{ productId: "product-1", quantity: 2, price: 100, selectedOptions: {} }],
};

// The claim carries the time the attempt started, so a delivery that finds it
// later can tell a live attempt from one that died holding the event.
const claimValue = () => expect.stringMatching(/^\{"at":\d+,"token":"[a-f0-9-]+"\}$/);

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
  db.$transaction.mockImplementation((work: any) => work(transactionView(db)));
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
  db.users.findFirst.mockResolvedValue(null);
  db.notifications.create.mockResolvedValue({});
});

// The any-order branch reads every order on the session (no status filter); the
// pre-split read asks for the completable statuses. The fake tells them apart by the
// where clause, so each case only has to say what the session holds.
const sessionRowsRead = (rows: any[]) => {
  db.orders.findMany.mockImplementation(async (args: any) =>
    args?.where?.sessionId && !args.where.status ? rows : [],
  );
};

describe("payment_intent.succeeded webhook", () => {
  it("marks the order paid and takes stock in one transaction", async () => {
    const { res } = await run();

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-1",
        status: { in: ["pending_payment", "abandoned"] },
        AND: [
          { OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }] },
        ],
      },
      // The method is written here too: checkout leaves it empty and this is
      // the first place that knows how the buyer paid.
      data: { status: "Paid", paymentIntentId: "pi_1", paymentMethod: "card",
        lastEventAt: expect.any(Date),
        // The fold's snapshot lands in the same write that moves the column, stamped with
        // the version it will be read at. Without it a paid order has no snapshot and every
        // screen folds the log instead, which is the path this suite's other cases cover.
        stateProjection: expect.objectContaining({ status: "Paid", version: 1, moneyState: "paid" }),
      },
    });
    // Stock first, because no reservation row stands behind this line.
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", stock: { gte: 2 } },
      data: { stock: { decrement: 2 }, totalSales: { increment: 2 } },
    });
    expect(db.cart_items.findMany).toHaveBeenCalledWith({
      where: { userId: "user-1", productId: { in: ["product-1"] } },
      select: { id: true, productId: true, quantity: true, variantKey: true },
    });
    // The confirmation is owed, not sent here: the claim marks it and the
    // order-notifications job sends it, so a slow SMTP server cannot hold
    // Stripe's delivery open and a crash cannot lose the mail.
    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { notifyPendingAt: expect.any(Date) } }),
    );
    expect(sendEmail).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("falls back to reservedStock when stock is short", async () => {
    db.products.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

    const { res } = await run();

    expect(db.products.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: "product-1", stock: { gte: 2 } },
      data: { stock: { decrement: 2 }, totalSales: { increment: 2 } },
    });
    expect(db.products.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: "product-1", reservedStock: { gte: 2 } },
      data: { reservedStock: { decrement: 2 }, totalSales: { increment: 2 } },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("clears the size that was bought and leaves the other size of the same product", async () => {
    // One shirt in M and L is two cart rows of one product id. Keying the
    // clearing by product took the bought total off both rows.
    db.orders.findMany.mockResolvedValue([
      {
        ...order,
        items: [
          {
            productId: "product-1",
            quantity: 2,
            price: 100,
            selectedOptions: { size: "M" },
            variantKey: "size=M",
          },
        ],
      },
    ]);
    db.cart_items.findMany.mockResolvedValue([
      { id: "cart-m", productId: "product-1", quantity: 2, variantKey: "size=M" },
      { id: "cart-l", productId: "product-1", quantity: 1, variantKey: "size=L" },
    ]);

    await run();

    expect(db.cart_items.delete).toHaveBeenCalledWith({ where: { id: "cart-m" } });
    expect(db.cart_items.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "cart-l" } }),
    );
    expect(db.cart_items.delete).not.toHaveBeenCalledWith({
      where: { id: "cart-l" },
    });
  });

  it("matches an order line written before variants to the option-less cart row", async () => {
    // The order line has no variantKey at all, as every order placed before
    // this change does. It stands for the "" line, and only that one.
    db.cart_items.findMany.mockResolvedValue([
      { id: "cart-plain", productId: "product-1", quantity: 2, variantKey: "" },
      { id: "cart-l", productId: "product-1", quantity: 1, variantKey: "size=L" },
    ]);

    await run();

    expect(db.cart_items.delete).toHaveBeenCalledWith({
      where: { id: "cart-plain" },
    });
    expect(db.cart_items.delete).not.toHaveBeenCalledWith({
      where: { id: "cart-l" },
    });
  });

  it("takes only the bought units out of the cart, not the whole line", async () => {
    db.cart_items.findMany.mockResolvedValue([
      { id: "cart-1", productId: "product-1", quantity: 3 },
    ]);

    await run();

    expect(db.cart_items.update).toHaveBeenCalledWith({
      where: { id: "cart-1" },
      data: { quantity: { decrement: 2 } },
    });
    expect(db.cart_items.delete).not.toHaveBeenCalled();
  });

  it("drops the cart line when the order takes all of it", async () => {
    db.cart_items.findMany.mockResolvedValue([
      { id: "cart-1", productId: "product-1", quantity: 2 },
    ]);

    await run();

    expect(db.cart_items.delete).toHaveBeenCalledWith({ where: { id: "cart-1" } });
    expect(db.cart_items.update).not.toHaveBeenCalled();
  });

  it("answers 500 and leaves the event unprocessed when no order exists at all", async () => {
    db.orders.findMany.mockResolvedValue([]);
    db.orders.findFirst.mockResolvedValue(null);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(500);
    // The claim was taken (that is what makes the delivery exclusive) and then
    // handed straight back, so Stripe's retry - which can arrive within seconds
    // - is handled again instead of being answered as a duplicate.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", claimValue(), "EX", 60, "NX");
    expect(cache.del).toHaveBeenCalledWith("stripe-event:evt_1");
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);
  });

  it("does nothing when another delivery already holds the event", async () => {
    // SET NX returns null when the key exists: a retry racing the first attempt
    // used to run the whole handler twice. The claim it finds is seconds old, so
    // the first attempt is still working and the retry is a no-op.
    cache.set.mockResolvedValueOnce(null);
    // Once, not for the rest of the file: the claim read gets this answer and
    // every later get falls back to the beforeEach default.
    cache.get.mockResolvedValueOnce(JSON.stringify({ at: Date.now() }));
    const { res } = await run();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.findMany).not.toHaveBeenCalled();
  });

  it("acknowledges a duplicate when the session's orders were already handled", async () => {
    // The session-wide read answers the orders the branch decides on; the pre-split
    // read filters by status and finds nothing to complete.
    sessionRowsRead([{ id: "order-1", paymentIntentId: "pi_1", status: "Paid", refundStatus: null }]);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);
  });

  // The paid-intent sweep cancels a charged order whose webhook never arrived and
  // queues its refund. A webhook that lands afterwards must not reopen it: a paid
  // order with a refund pending is worse than either outcome alone.
  it("does not reopen an order the sweep already cancelled and queued for a refund", async () => {
    // The session holds a Paid sibling as well, so the branch has to see both: the
    // sweep-cancelled order is the one carrying a refund status, and the sibling is
    // what makes a single arbitrary row the wrong read.
    sessionRowsRead([
      { id: "order-2", paymentIntentId: "pi_1", status: "Paid", refundStatus: null },
      { id: "order-1", paymentIntentId: "pi_1", status: "Cancelled", refundStatus: "pending" },
    ]);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    // Nothing was completed: the refund job owns this order's money.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    // Marked apart from an ordinary duplicate, so the delivery that found a
    // sweep-cancelled order can be told from a redelivery.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "refund-queued", "EX", 86400);
  });

  it("flags a second paid intent for reconciliation instead of marking it processed", async () => {
    sessionRowsRead([{ id: "order-1", paymentIntentId: "pi_other", status: "Paid", refundStatus: null }]);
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
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", claimValue(), "EX", 60, "NX");
    expect(cache.del).toHaveBeenCalledWith("stripe-event:evt_1");
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_1", "processed", "EX", 86400);
  });

  it("hands the claim back when the handler throws, so the retry is not swallowed", async () => {
    db.orders.findMany.mockRejectedValue(new Error("mongo is down"));

    const { next } = await run();

    expect(next).toHaveBeenCalled();
    expect(cache.eval).toHaveBeenCalledWith(expect.any(String), 1, "stripe-event:evt_1", cache.set.mock.calls[0][1]);
    expect(cache.del).not.toHaveBeenCalled();
  });

  it("does nothing when another delivery already holds the event", async () => {
    // SET NX returns null when the key exists: a retry racing the first attempt
    // used to run the whole handler twice. The claim it finds is seconds old, so
    // the first attempt is still working and the retry is a no-op.
    cache.set.mockResolvedValueOnce(null);
    // Once, not for the rest of the file: the claim read gets this answer and
    // every later get falls back to the beforeEach default.
    cache.get.mockResolvedValueOnce(JSON.stringify({ at: Date.now() }));
    const { res } = await run();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.findMany).not.toHaveBeenCalled();
  });

  it("refunds, closes the order and tells the buyer when stock ran out", async () => {
    db.products.updateMany.mockResolvedValue({ count: 0 });
    // a real transaction would roll back, the mock just rethrows
    const { res, next } = await run();

    // The buyer paid and gets their money back, so silence is not an option.
    expect(sendEmail).toHaveBeenCalledWith(
      "z@example.com",
      expect.stringContaining("refund"),
      "order-out-of-stock-refund",
      expect.objectContaining({ amount: "200.00", refunded: true }),
    );
    expect(db.notifications.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ receiverId: "user-1" }),
      }),
    );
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
  it("counts a coupon through the claim transaction, so a failed claim burns nothing", async () => {
    // The counter and the redemption row are written on the transaction
    // handle: if the claim rolls back, the coupon goes with it.
    const tx = {
      ...db,
      discount_codes: {
        findUnique: jest.fn().mockResolvedValue({ id: "code-1", usedCount: 0, maxUses: 5, perUserLimit: null }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      coupon_redemptions: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        // The completion asks whether the use is already on record before it counts it.
        findFirst: jest.fn().mockResolvedValue(null),
      },
      // The checkout held a use for this session; the payment converts it.
      coupon_claims: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    db.$transaction.mockImplementation((work: any) => work(asTransactionHandle(tx)));
    db.discount_codes.findUnique.mockResolvedValue({ id: "code-1" });
    db.orders.findMany.mockResolvedValue([{ ...order, couponCode: "SAVE10", discountAmount: 20 }]);

    await run();

    expect(tx.discount_codes.updateMany).toHaveBeenCalledWith({
      where: { id: "code-1", usedCount: 0 },
      data: { usedCount: { increment: 1 } },
    });
    expect(tx.coupon_redemptions.create).toHaveBeenCalled();
    expect(tx.coupon_claims.deleteMany).toHaveBeenCalledWith({
      where: { sessionId: order.sessionId },
    });
  });
});

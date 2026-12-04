// Starting a checkout: the reservation and the pending orders are one write.
jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
    accounts = { retrieve: jest.fn() };
    paymentIntents = {
      create: jest.fn(),
      retrieve: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn(),
    };
    constructor() {
      (globalThis as any).__stripe = this;
    }
  };
}, { virtual: true });

jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => {
  const actual = jest.requireActual(
    "../../apps/order-service/src/utils/resolve-cart-pricing",
  );
  return {
    ...actual,
    resolveCartFromDb: jest.fn(),
    revalidateSessionTotal: jest.fn().mockResolvedValue(undefined),
  };
});

jest.mock("../../apps/order-service/src/utils/resolve-coupon", () => ({
  resolveCouponFromDb: jest.fn().mockResolvedValue(null),
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn().mockResolvedValue(null),
    del: jest.fn(),
    set: jest.fn(),
    setex: jest.fn().mockResolvedValue("OK"),
  },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    address: { findFirst: jest.fn() },
    shops: { findMany: jest.fn() },
    orders: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    products: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({ id: "row" }),
    },
  },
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

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { createPaymentSession } from "../../apps/order-service/src/controllers/order";
import { resolveCartFromDb } from "../../apps/order-service/src/utils/resolve-cart-pricing";

const db = prisma as any;
const mockedRedis = redis as any;
const mockedResolveCart = resolveCartFromDb as jest.Mock;

const cart = [
  { id: "product-a", quantity: 2, sale_price: 50, shopId: "shop-a", selectedOptions: {} },
  { id: "product-b", quantity: 1, sale_price: 30, shopId: "shop-b", selectedOptions: {} },
];

const call = async () => {
  const req: any = {
    body: { cart, selectedAddressId: "0123456789abcdef01234567" },
    user: { id: "user-1" },
  };
  const res: any = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  const next = jest.fn();
  await createPaymentSession(req, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation((work: any) => work(db));
  db.address.findFirst.mockResolvedValue({ id: "0123456789abcdef01234567", name: "Z", street: "1" });
  db.shops.findMany.mockResolvedValue([
    { id: "shop-a", sellerId: "seller-a", sellers: { stripeId: "acct_a" } },
    { id: "shop-b", sellerId: "seller-b", sellers: { stripeId: "acct_b" } },
  ]);
  db.orders.create.mockResolvedValue({ id: "order-1" });
  db.stock_reservations.count.mockResolvedValue(0);
  db.stock_reservations.findMany.mockResolvedValue([]);
  db.products.updateMany.mockResolvedValue({ count: 1 });
  mockedRedis.get.mockResolvedValue(null);
  mockedRedis.setex.mockResolvedValue("OK");
  mockedResolveCart.mockResolvedValue({ cart, subtotal: 130 });
});

describe("createPaymentSession", () => {
  it("reserves the stock and creates every shop's order in one transaction", async () => {
    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // Both shops get their own pending order, on one session.
    expect(db.orders.create).toHaveBeenCalledTimes(2);
    const shopIds = db.orders.create.mock.calls.map((c: any) => c[0].data.shopId);
    expect(shopIds.sort()).toEqual(["shop-a", "shop-b"]);
    // The reservation row for each line is written before the orders.
    expect(db.stock_reservations.create).toHaveBeenCalledTimes(2);
    // The session is stored only after the commit.
    expect(mockedRedis.setex).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({ sessionId: expect.any(String) });
  });

  it("leaves nothing behind when the second shop's order cannot be created", async () => {
    db.orders.create
      .mockResolvedValueOnce({ id: "order-1" })
      .mockRejectedValueOnce(new Error("mongo hiccup"));

    const { res, next } = await call();

    // The failure surfaces; no session is written, so nothing can resume a
    // half-created checkout.
    expect(next).toHaveBeenCalled();
    expect(mockedRedis.setex).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(201);
    // Both writes happened inside the one transaction, which is what rolls
    // them back together.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.orders.create).toHaveBeenCalledTimes(2);
  });

  it("gives the reservation and the orders back when the session cannot be stored", async () => {
    mockedRedis.setex.mockRejectedValue(new Error("redis down"));
    db.stock_reservations.count.mockResolvedValue(2);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-a", productId: "product-a", quantity: 2 },
      { id: "row-b", productId: "product-b", quantity: 1 },
    ]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(500);
    // The rows are released...
    expect(db.stock_reservations.updateMany).toHaveBeenCalledTimes(2);
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-a", reservedStock: { gte: 2 } },
      data: { stock: { increment: 2 }, reservedStock: { decrement: 2 } },
    });
    // ...and the recovery email for the cart is suppressed, while the orders
    // stay pending_payment so the cron can still release their rows.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { sessionId: expect.any(String), status: "pending_payment" },
      data: {
        recoveryEmailSentAt: expect.any(Date),
        updatedAt: expect.any(Date),
      },
    });
  });
  it("retries a transient write conflict and places the order on the next try", async () => {
    const conflict: any = new Error("WriteConflict");
    conflict.code = "P2034";
    db.$transaction
      .mockRejectedValueOnce(conflict)
      .mockImplementation((work: any) => work(db));

    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("answers 409 with something the buyer can act on when the conflict keeps losing", async () => {
    const conflict: any = new Error("WriteConflict");
    conflict.code = "P2034";
    db.$transaction.mockRejectedValue(conflict);

    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledTimes(3);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: expect.stringContaining("try again"),
    });
    // No session is stored for a checkout that never placed an order.
    expect(mockedRedis.setex).not.toHaveBeenCalled();
  });

  it("closes the orders before releasing, and clears the keys, when the session cannot be stored", async () => {
    mockedRedis.setex.mockRejectedValue(new Error("redis down"));
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-a", productId: "product-a", quantity: 2 },
    ]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(500);
    // The orders are claimed before the release runs, so a failure in the
    // release cannot leave them for the cron to abandon and email about.
    const claimOrder = db.orders.updateMany.mock.invocationCallOrder[0];
    const releaseOrder = db.stock_reservations.updateMany.mock.invocationCallOrder[0];
    expect(claimOrder).toBeLessThan(releaseOrder);
    // The orders stay pending_payment so the lifecycle cron can still release
    // their rows if the release above fails; only the email is suppressed.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { sessionId: expect.any(String), status: "pending_payment" },
      data: {
        recoveryEmailSentAt: expect.any(Date),
        updatedAt: expect.any(Date),
      },
    });
    // The session key is cleared: it must not stay live for its window
    // pointing at a session with no claimable order. The user pointer is left
    // alone because it no longer points here.
    expect(mockedRedis.del).toHaveBeenCalledWith(
      expect.stringContaining("payment-session:"),
    );
    expect(mockedRedis.del).toHaveBeenCalledTimes(1);
  });

  it("still answers 500 when the release itself fails", async () => {
    mockedRedis.setex.mockRejectedValue(new Error("redis down"));
    db.stock_reservations.count.mockRejectedValue(new Error("mongo blip"));

    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
    // The email is still suppressed, and the orders stay pending_payment so
    // the cron picks them up and releases their rows.
    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          recoveryEmailSentAt: expect.any(Date),
        }),
      }),
    );
  });
  it("clears the user pointer only when it still points at this session", async () => {
    mockedRedis.setex.mockRejectedValue(new Error("redis down"));
    // No session to replace on the way in; by the time the cleanup runs, a
    // newer checkout owns the pointer.
    mockedRedis.get
      .mockResolvedValueOnce(null)
      .mockResolvedValue("a-newer-session");

    await call();

    // A checkout that started in the meantime owns the pointer now.
    expect(mockedRedis.del).toHaveBeenCalledTimes(1);
    expect(mockedRedis.del).toHaveBeenCalledWith(
      expect.stringContaining("payment-session:"),
    );
  });

  it("closes the buyer's old pending orders, cancels their intent and clears the old session when its window ran out", async () => {
    // No pointer, no session data: the old orders can only be found by user.
    mockedRedis.get.mockResolvedValue(null);
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      status: "requires_payment_method",
    });
    db.orders.findMany.mockResolvedValueOnce([
      {
        id: "old-order",
        sessionId: "old-session",
        paymentIntentId: "pi_old",
        items: [{ productId: "product-a", quantity: 2 }],
      },
    ]);

    await call();

    // Only orders past their checkout window, and never this session's own.
    expect(db.orders.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: "user-1",
          status: "pending_payment",
          sessionId: { not: expect.any(String) },
          OR: expect.arrayContaining([
            { checkoutExpiresAt: { lt: expect.any(Date) } },
          ]),
        }),
      }),
    );
    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "old-order", status: "pending_payment" },
        data: expect.objectContaining({ status: "abandoned" }),
      }),
    );
    expect((globalThis as any).__stripe.paymentIntents.cancel).toHaveBeenCalledWith("pi_old");
    // The old checkout page still holds this id; without the delete its
    // verify call would load a session whose orders are already abandoned.
    expect(mockedRedis.del).toHaveBeenCalledWith("payment-session:old-session");
  });

  it("leaves an old order alone while its intent is already moving money", async () => {
    mockedRedis.get.mockResolvedValue(null);
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      status: "processing",
    });
    db.orders.findMany.mockResolvedValueOnce([
      {
        id: "old-order",
        sessionId: "old-session",
        paymentIntentId: "pi_old",
        items: [{ productId: "product-a", quantity: 2 }],
      },
    ]);

    await call();

    // The webhook owns an intent that is mid-payment; closing the order here
    // would abandon a purchase the buyer is completing right now.
    expect(db.orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "old-order", status: "pending_payment" } }),
    );
    expect((globalThis as any).__stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(mockedRedis.del).not.toHaveBeenCalledWith("payment-session:old-session");
  });

  it("leaves an old order pending when its intent cannot be read", async () => {
    mockedRedis.get.mockResolvedValue(null);
    (globalThis as any).__stripe.paymentIntents.retrieve.mockRejectedValue(
      new Error("stripe unreachable"),
    );
    db.orders.findMany.mockResolvedValueOnce([
      {
        id: "old-order",
        sessionId: "old-session",
        paymentIntentId: "pi_old",
        items: [{ productId: "product-a", quantity: 2 }],
      },
    ]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(201);
    expect(db.orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "old-order", status: "pending_payment" } }),
    );
    expect((globalThis as any).__stripe.paymentIntents.cancel).not.toHaveBeenCalled();
  });

  // The replaced session's hold is given back only after the new one is taken.
  // Releasing first put the units back into the open, a competitor could take
  // them in the gap, and the buyer's own re-checkout then failed on the cart
  // they had just replaced.
  describe("when this checkout replaces an older session", () => {
    const oldOrder = { id: "order-old", items: [{ productId: "product-a", quantity: 1 }] };
    const oldSession = {
      userId: "user-1",
      cart: [{ id: "product-a", quantity: 1 }],
      shippingAddressId: "0123456789abcdef01234567",
      paymentIntentId: "pi_old",
    };

    beforeEach(() => {
      mockedRedis.get.mockImplementation(async (key: string) => {
        if (key === "payment-session-user:user-1") return "old-session";
        if (key === "payment-session:old-session") return JSON.stringify(oldSession);
        return null;
      });
      db.orders.findMany.mockResolvedValueOnce([oldOrder]);
    });

    it("gives the old hold back once the new one is taken", async () => {
      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      expect(db.orders.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "order-old", status: "pending_payment" } }),
      );
      expect(mockedRedis.del).toHaveBeenCalledWith("payment-session:old-session");
    });

    it("leaves a pointer that a second tab has already moved on", async () => {
      // The pointer names the old session when this checkout reads it, and a
      // second tab's id by the time the replaced session is closed.
      let pointerReads = 0;
      mockedRedis.get.mockImplementation(async (key: string) => {
        if (key === "payment-session-user:user-1") {
          pointerReads += 1;
          return pointerReads === 1 ? "old-session" : "other-session";
        }
        if (key === "payment-session:old-session") return JSON.stringify(oldSession);
        return null;
      });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      expect(mockedRedis.del).toHaveBeenCalledWith("payment-session:old-session");
      expect(mockedRedis.del).not.toHaveBeenCalledWith("payment-session-user:user-1");
    });

    it("lets the buyer re-checkout the last unit their old session still holds", async () => {
      // The shelf is empty and the only unit is the one this buyer holds in the
      // session they are replacing. Their own hold has to count as available to
      // them, or re-checking-out the same cart fails on stock they own.
      let available = 0;
      const ownHeld = 1;
      db.products.updateMany.mockImplementation(async (args: any) => {
        const wanted = args?.where?.stock?.gte;
        if (typeof wanted !== "number") return { count: 1 };
        const usable = available + ownHeld;
        if (usable < wanted) return { count: 0 };
        available = usable - wanted;
        return { count: 1 };
      });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
    });

    it("keeps the old hold when the new reservation fails", async () => {
      db.products.updateMany.mockResolvedValue({ count: 0 });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(409);
      expect(db.orders.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "order-old", status: "pending_payment" } }),
      );
      expect(mockedRedis.del).not.toHaveBeenCalledWith("payment-session:old-session");
    });
  });
})

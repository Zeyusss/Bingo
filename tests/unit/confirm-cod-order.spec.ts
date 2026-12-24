// Cash on delivery: placing the order and the guards around it.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
    paymentIntents = {
      create: jest.fn().mockResolvedValue({ client_secret: "secret_123" }),
    };
  };
}, { virtual: true });


jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => {
  const actual = jest.requireActual(
    "../../apps/order-service/src/utils/resolve-cart-pricing",
  );
  return {
    ...actual,
    revalidateSessionTotal: jest.fn().mockResolvedValue(undefined),
  };
});

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      // The both-types owner read asks the raw pipeline for the string-keyed ids before it builds
      // the typed where, so the double has to carry the method the real client has - the same
      // reason the comment below gives for findFirst.
      aggregateRaw: jest.fn(async () => []),
      // The closed-session answer asks for a Paid order of the session, so the
      // mock has to carry the method the real client has.
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    products: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
    productAnalytics: { upsert: jest.fn() },
    userAnalytics: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    shops: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn() },
  },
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
import { revalidateSessionTotal, PriceChangedError, PersonalizationRequiredAtConfirmError } from "../../apps/order-service/src/utils/resolve-cart-pricing";
import prisma from "@packages/libs/prisma";

// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import { confirmCashOnDelivery } from "../../apps/order-service/src/controllers/order";

const mockedRedis = redis as any;
const mockedPrisma = prisma as any;

const session = {
  userId: "user-1",
  shippingAddressId: "addr-1",
  sellers: [{ stripeAccountId: "acct_1" }],
  totalAmount: 200,
};

const pendingOrder = {
  id: "order-1",
  shopId: "shop-1",
  sessionId: "session-1",
  userId: "user-1",
  total: 200,
  discountAmount: 0,
  couponCode: null,
  shippingAddressSnapshot: {
    name: "Zeyad",
    street: "1 Nile St",
    city: "Cairo",
    country: "Egypt",
    zip: "11311",
  },
  items: [
    { productId: "product-1", quantity: 2, price: 100, selectedOptions: {} },
  ],
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const makeReq = (body: any = { sessionId: "session-1" }, user: any = { id: "user-1", name: "Zeyad", email: "z@example.com" }) => ({
  body,
  user,
});

const call = async (req: any) => {
  const res = makeRes();
  const next = jest.fn();
  await confirmCashOnDelivery(req, res, next);
  return { res, next };
};

const { resetRawCommandDoubles } = require("../helpers/raw-command");

const originalEnableCod = process.env.ENABLE_COD;

beforeEach(() => {
  jest.clearAllMocks();
  // The raw command's store lives as long as this file's mocked client, so it has to start each
  // case where that case's row is: the writer now refuses a reply that is not the number its own
  // read computed, and a store left climbing from the previous case answers a version this case's
  // row never reached.
  resetRawCommandDoubles();
  delete process.env.ENABLE_COD;
  mockedRedis.get.mockResolvedValue(JSON.stringify(session));
  mockedRedis.del.mockResolvedValue(1);
  mockedPrisma.orders.findMany.mockResolvedValue([pendingOrder]);
  // No paid order by default: the closed-session cases below are about sessions
  // nothing was paid for, and one case opts into a paid one.
  mockedPrisma.orders.findFirst.mockResolvedValue(null);
  mockedPrisma.$transaction.mockImplementation((work: any) => work(transactionView(mockedPrisma)));
  mockedPrisma.orders.updateMany.mockResolvedValue({ count: 1 });
  mockedPrisma.products.updateMany.mockResolvedValue({ count: 1 });
  mockedPrisma.products.findUnique.mockResolvedValue({ stock: 5, title: "Mug" });
  mockedPrisma.products.findMany.mockResolvedValue([{ id: "product-1", stock: 5, title: "Mug" }]);
  mockedPrisma.products.update.mockResolvedValue({});
  mockedPrisma.productAnalytics.upsert.mockResolvedValue({});
  mockedPrisma.userAnalytics.findUnique.mockResolvedValue(null);
  mockedPrisma.userAnalytics.create.mockResolvedValue({});
  mockedPrisma.shops.findMany.mockResolvedValue([
    { id: "shop-1", sellerId: "seller-1", name: "Nile Crafts" },
  ]);
  mockedPrisma.users.findFirst.mockResolvedValue({ id: "admin-1" });
  mockedPrisma.notifications.create.mockResolvedValue({});
});

afterAll(() => {
  if (originalEnableCod === undefined) {
    delete process.env.ENABLE_COD;
  } else {
    process.env.ENABLE_COD = originalEnableCod;
  }
});

describe("confirmCashOnDelivery", () => {
  it("turns cash on delivery off when ENABLE_COD is false", async () => {
    process.env.ENABLE_COD = "false";

    const { res, next } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockedPrisma.orders.findMany).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("asks for a session id", async () => {
    const { res } = await call(makeReq({}));

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: "We could not tell which checkout this was, so nothing was charged and no order was placed. Go back to your cart and start the checkout again." }),
    );
    expect(mockedRedis.get).not.toHaveBeenCalled();
  });

  it("rejects a session that does not exist", async () => {
    mockedRedis.get.mockResolvedValue(null);
    mockedPrisma.orders.findFirst.mockResolvedValue(null);

    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockedPrisma.orders.findMany).not.toHaveBeenCalled();
  });

  it("answers a vanished session with the closed-checkout code the page keys on", async () => {
    mockedRedis.get.mockResolvedValue(null);
    mockedPrisma.orders.findFirst.mockResolvedValue(null);

    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(404);
    const body = res.json.mock.calls[0][0];
    // Without this code the page fell through to its inline red error and left
    // the buyer on a pay button for a checkout that no longer exists.
    expect(body.code).toBe("checkout_session_gone");
    expect(body.message).toMatch(/no longer open/);
    expect(mockedPrisma.orders.findMany).not.toHaveBeenCalled();
  });

  // Cash on delivery reaches the same answer by the same route: a buyer clicks
  // pay on a checkout whose session has expired, and if that checkout was
  // already paid for, the closed-checkout screen sends them to a cart that no
  // longer holds anything. The Paid order is what they need instead.
  it("sends a buyer whose paid session has expired to the order", async () => {
    mockedRedis.get.mockResolvedValue(null);
    mockedPrisma.orders.findFirst.mockResolvedValueOnce({ id: "order-paid" });

    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(409);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe("payment_already_succeeded");
    expect(body.details).toEqual({ orderId: "order-paid" });
    expect(mockedPrisma.orders.findMany).not.toHaveBeenCalled();
  });

  // The same shape for cash on delivery: the session expired and the order it
  // left is unpaid, so the buyer is sent to the order and told nothing about
  // money, because none moved.
  it("sends a buyer with an unpaid order on an expired session to the order", async () => {
    mockedRedis.get.mockResolvedValue(null);
    mockedPrisma.orders.findFirst.mockImplementation(async (args: any) =>
      args?.where?.status === "Paid" ? null : { id: "order-unpaid" },
    );

    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(409);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe("checkout_closed_with_order");
    expect(body.details).toEqual({ orderId: "order-unpaid" });
  });

  it("rejects a session that belongs to someone else", async () => {
    const { res } = await call(makeReq({ sessionId: "session-1" }, { id: "user-2" }));

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: "This checkout was started from a different account, so it cannot be used here. Nothing was charged from this page. Sign in with the account you started it with." }),
    );
    expect(mockedPrisma.orders.findMany).not.toHaveBeenCalled();
  });

  it("asks for a delivery address", async () => {
    mockedRedis.get.mockResolvedValue(
      JSON.stringify({ ...session, shippingAddressId: null }),
    );

    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockedPrisma.orders.findMany).not.toHaveBeenCalled();
  });

  it("rejects a session with no pending order", async () => {
    mockedPrisma.orders.findMany.mockResolvedValue([]);

    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockedPrisma.orders.updateMany).not.toHaveBeenCalled();
  });

  it("answers 409 when prices changed since the session started", async () => {
    (revalidateSessionTotal as jest.Mock).mockRejectedValueOnce(new PriceChangedError());

    const { res, next } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedRedis.del).not.toHaveBeenCalled();
  });

  it("answers 409 when the seller made personalization required after the session started", async () => {
    // Row 314 follow-up: cash on delivery takes the same last step, and the
    // session is not cleared, so the buyer can go back and add the text.
    (revalidateSessionTotal as jest.Mock).mockRejectedValueOnce(
      new PersonalizationRequiredAtConfirmError(
        "Mug needs your personalization details before you can order it. Add them and check out again.",
      ),
    );

    const { res, next } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedRedis.del).not.toHaveBeenCalled();
  });

  it("refuses to take stock that is not there", async () => {
    // Neither the reservation conversion nor the direct fallback finds enough.
    mockedPrisma.products.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(409);
    expect(mockedRedis.del).not.toHaveBeenCalled();
  });

  it("answers 409 when the stock runs out during the transaction", async () => {
    mockedPrisma.products.updateMany.mockResolvedValue({ count: 0 });

    const { res, next } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();
    expect(mockedPrisma.productAnalytics.upsert).not.toHaveBeenCalled();
    expect(mockedRedis.del).not.toHaveBeenCalled();
  });

  it("does not place an order that was already claimed", async () => {
    mockedPrisma.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(409);
    expect(mockedPrisma.products.updateMany).not.toHaveBeenCalled();
  });

  it("places the order as Pending and takes the stock", async () => {
    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      orderId: "order-1",
      orderIds: ["order-1"],
    });
    expect(mockedPrisma.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-1",
        status: { in: ["pending_payment"] },
        // Never a stamped order: a reconciliation stamp means a person owns it.
        AND: [
          { OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }] },
        ],
      },
      // The channel the four predicates that filter this column match.
      data: { status: "Pending", paymentMethod: "cod",
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),
      },
    });
    // Stock first: this line has no reservation row behind it, and its units
    // are in stock (an abandoned order releases its hold).
    expect(mockedPrisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", stock: { gte: 2 } },
      data: { stock: { decrement: 2 }, totalSales: { increment: 2 } },
    });
    expect(mockedRedis.del).toHaveBeenCalledWith("payment-session:session-1");
    expect(mockedRedis.del).toHaveBeenCalledWith("payment-session-user:user-1");
  });

  // The writer that survives, pinned. Two writers of a product's purchases were
  // removed (the storefront beacon and the analytics consumer) because only this
  // one knows a sale happened; if this block is ever deleted, the counter quietly
  // becomes zero and no other assertion notices.
  it("counts the purchase by the quantity of each line, and records the action", async () => {
    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockedPrisma.productAnalytics.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { productId: "product-1" },
        create: expect.objectContaining({ productId: "product-1", purchases: 2 }),
        update: expect.objectContaining({ purchases: { increment: 2 } }),
      }),
    );
    // The buyer's own history, which the recommendation service reads with
    // purchase weighted highest: the action and the product id are the two fields
    // it looks at.
    expect(mockedPrisma.userAnalytics.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: "user-1",
          actions: [expect.objectContaining({ action: "purchase", productId: "product-1" })],
        }),
      }),
    );
  });

  it("falls back to reservedStock when stock is short", async () => {
    mockedPrisma.products.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const { res } = await call(makeReq());

    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockedPrisma.products.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: "product-1", stock: { gte: 2 } },
      data: { stock: { decrement: 2 }, totalSales: { increment: 2 } },
    });
    expect(mockedPrisma.products.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: "product-1", reservedStock: { gte: 2 } },
      data: { reservedStock: { decrement: 2 }, totalSales: { increment: 2 } },
    });
  });
});

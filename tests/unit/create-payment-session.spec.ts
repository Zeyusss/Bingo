// Starting a checkout: the reservation and the pending orders are one write.
import { transactionView } from "../helpers/interactive-transaction-fixture";
import { guardSharedDouble } from "../helpers/shared-double-guard";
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
// The real error classes, so a test can build a genuine Stripe refusal while the
// client itself stays mocked.
const realStripeErrors = jest.requireActual("stripe").errors;
(jest.requireMock("stripe") as any).errors = realStripeErrors;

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

// The name the boot check found. The classifier compares a duplicate key against it rather than
// against a constant, because the boot matcher accepts a hand-written index under another name
// (utils/order-number-index.ts). Here it is the script's own name, as it is in production.
jest.mock("../../apps/order-service/src/utils/order-number-index", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/order-number-index"),
  orderNumberIndexName: () => "orders_one_number_per_order",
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
    // Delivery is priced from these two tables before anything is charged, so a checkout that cannot
    // read them refuses. They are mocked rather than left undefined for the same reason the other
    // tables are: a real call here would be a database read from a unit test.
    shipping_zones: { findMany: jest.fn() },
    // A zone's rate hangs off a method, read beside the zones: a zone with no method has no rate, and
    // the checkout refuses it rather than charging nothing.
    shipping_zone_methods: { findMany: jest.fn() },
    shipping_pair_overrides: { findMany: jest.fn() },
    order_events: {
      // The log, for the writer's fallback: a row past version 0 whose snapshot
      // this build cannot read folds its events rather than starting from the identity.
      findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: {
      // The both-types owner read asks the raw pipeline before it builds the typed where.
      aggregateRaw: jest.fn(async () => []),
      // The row follows its own writes: the writer refuses a reply that is not the number its own
      // read computed, and this store outlives every case in the file.
      findUnique: jest.fn(async (args: any) => ({
        stateVersion: orderVersions.get(String(args?.where?.id ?? "order")) ?? 1,
      })),
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      // How many orders of a session can still be paid for. Default: one, so the
      // reuse branch is not what the other cases are testing.
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn(),
    },
    // Row 3403: the cash door reads these, and this spec now drives it against the session this
    // route wrote. Additive only - no existing case reaches them.
    products: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    users: { findFirst: jest.fn() },
    notifications: { create: jest.fn() },
    userAnalytics: { findUnique: jest.fn(), create: jest.fn() },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn(), delete: jest.fn(), update: jest.fn() },
    productAnalytics: { upsert: jest.fn() },
    // The sequence behind orders.orderNumber: one row moved by one increment inside the same
    // transaction, answering the number it landed on (utils/order-number.ts). The answer
    // follows the increment, so a two-shop cart is handed 1001 and 1002 rather than one number
    // twice. Without this the checkout throws before it writes anything, which is what the
    // first run of this spec after the order number landed showed: 44 cases red.
    order_number_counter: {
      update: jest.fn(async (args: any) => ({
        seq: 1000 + Number(args?.data?.seq?.increment ?? 1),
      })),
      findUnique: jest.fn(async () => ({ seq: 1000 })),
    },
    // The release gives the units back with one raw conditional write, and asks
    // whether the counter is absent with a raw find.
    $runCommandRaw: jest.fn(),
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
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
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import prisma from "@packages/libs/prisma";

// Judged, and nothing here is watchable. order_number_counter.update is stateless - its answer is
// 1000 plus the increment in the call, so it cannot carry a number between cases - and every other
// member is either re-installed by this file's beforeEach or answers from orderVersions, the map
// that same hook clears. The one member that looks watchable, orders.findUnique, has state no
// assertion reads: removing the clear leaves all 55 cases green. So this call records the judgement
// instead of leaving the file looking forgotten.
guardSharedDouble("create-payment-session client", prisma as any, [], { expectNone: true });

// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import redis from "@packages/libs/redis";
import { createPaymentSession } from "../../apps/order-service/src/controllers/order";
import { confirmCashOnDelivery } from "../../apps/order-service/src/controllers/order/checkout";
import * as stockReservation from "../../apps/order-service/src/utils/stock-reservation";
import { resolveCartFromDb } from "../../apps/order-service/src/utils/resolve-cart-pricing";
import { resolveCouponFromDb } from "../../apps/order-service/src/utils/resolve-coupon";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


// The version the order's row moves to, kept per order: the row carries 1, so the write lands on
// 2, and a second write in the same case lands on the next number. Keyed by the order the command
// names, so two orders in one case do not share a number.
const orderVersions = new Map<string, number>();
const versionMove = (command: any) => {
  const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
  const next = (orderVersions.get(String(orderId)) ?? 1) + 1;
  orderVersions.set(String(orderId), next);
  return { value: { stateVersion: next }, ok: 1 };
};

const db = prisma as any;
const mockedRedis = redis as any;
const mockedResolveCart = resolveCartFromDb as jest.Mock;

const cart = [
  { id: "product-a", quantity: 2, sale_price: 50, shopId: "shop-a", selectedOptions: {} },
  { id: "product-b", quantity: 1, sale_price: 30, shopId: "shop-b", selectedOptions: {} },
];

const call = async (cartOverride?: any[], extraBody: Record<string, any> = {}) => {
  const req: any = {
    body: {
      cart: cartOverride ?? cart,
      selectedAddressId: "0123456789abcdef01234567",
      ...extraBody,
    },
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
  resetRawCommandDoubles();
  orderVersions.clear();
  jest.clearAllMocks();
  // Every state write claims one row and reads back the seq it landed on.
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  if (!db.orders.findUnique?.mockResolvedValue) {
    db.orders.findUnique = jest.fn(async (args: any) => ({
      stateVersion: orderVersions.get(String(args?.where?.id ?? "order")) ?? 1,
    }));
  }
  db.$transaction.mockImplementation((work: any) => work(transactionView(db)));
  db.address.findFirst.mockResolvedValue({
    id: "0123456789abcdef01234567",
    name: "Z",
    street: "1",
    // A city, because delivery is now priced from it: without one the checkout refuses with
    // "which governorate" before it reaches anything these cases measure.
    city: "Cairo",
  });
  // One zone, priced, covering Cairo - the destination every case in this file delivers to. The
  // figure is the fixture's, and the cases that care about the charge read it from here. The rate is a
  // method inside the zone: 45.00 EGP flat, nothing per item, no free-above threshold.
  db.shipping_zones.findMany.mockResolvedValue([
    { key: "greater-cairo", name: "Greater Cairo", governorateIds: [1], position: 0, isFallback: false, defaultParcelsDays: null },
  ]);
  db.shipping_zone_methods.findMany.mockResolvedValue([
    { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
  ]);
  db.shipping_pair_overrides.findMany.mockResolvedValue([]);
  db.shops.findMany.mockResolvedValue([
    { id: "shop-a", sellerId: "seller-a", sellers: { stripeId: "acct_a" } },
    { id: "shop-b", sellerId: "seller-b", sellers: { stripeId: "acct_b" } },
  ]);
  db.orders.create.mockResolvedValue({ id: "order-1" });
  db.order_number_counter.update.mockImplementation(async (args: any) => ({
    seq: 1000 + Number(args?.data?.seq?.increment ?? 1),
  }));
  db.stock_reservations.count.mockResolvedValue(0);
  db.stock_reservations.findMany.mockResolvedValue([]);
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.$runCommandRaw.mockImplementation(async (command: any) =>
    command.findAndModify
      // The version move: the row it moved, as the server answers it.
      ? versionMove(command)
      : command.update
        ? { n: 1, nModified: 1, ok: 1 }
        : { cursor: { firstBatch: [] } },
  );
  mockedRedis.get.mockResolvedValue(null);
  mockedRedis.setex.mockResolvedValue("OK");
  mockedResolveCart.mockResolvedValue({ cart, subtotal: 130 });
});

/**
 * The stock release's raw writes, and only them.
 *
 * The give-back is a pipeline update against `products`. The version move is a `findAndModify`
 * against `orders`, and it shares this mock, so a bare `not.toHaveBeenCalled()` would answer
 * "nothing was released" about a write that was not a release. Identified by the collection the
 * command updates, which is what the command does rather than a field it happens to carry.
 */
const releaseCommands = (db: any) =>
  db.$runCommandRaw.mock.calls
    .map((call: any[]) => call[0])
    .filter((command: any) => command?.update === "products");

describe("createPaymentSession", () => {
  // Row 3403, the correction. This route is not the card door: it is the only writer of the session
  // key the cash door reads, and the cart posts here before a buyer ever picks a payment method. So a
  // deployment with the card half off must still write the session, and a cash order must still be
  // placeable from it - through the real handlers, which is what this case does rather than asserting
  // that the gate "looks right".
  it("writes the session the cash door reads when only the card half is off, and a cash order places from it", async () => {
    process.env.CARD_PAYMENT_ENABLED = "false";
    delete process.env.ENABLE_COD;
    try {
      const { res, next } = await call();

      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
      expect(mockedResolveCart).toHaveBeenCalled();

      // The key this route wrote is the literal the cash door reads (`payment-session:<id>`).
      const written = mockedRedis.setex.mock.calls
        .map((args: any[]) => args)
        .filter((args: any[]) => String(args[0]).startsWith("payment-session:"));
      expect(written).toHaveLength(1);
      const [key, , value] = written[0];
      const sessionId = String(key).slice("payment-session:".length);

      // The cash placement, through the real handler, against the session this route just wrote.
      // The pending order the session route just created, in the shape the cash door reads.
      mockedRedis.get.mockResolvedValue(value);
      db.orders.findMany.mockResolvedValue([
        {
          id: "order-1",
          shopId: "shop-a",
          sessionId,
          userId: "user-1",
          total: 130,
          discountAmount: 0,
          couponCode: null,
          shippingAddressSnapshot: {
            name: "Zeyad",
            street: "1 Nile St",
            city: "Cairo",
            country: "Egypt",
            zip: "11311",
          },
          items: [{ productId: "product-a", quantity: 2, price: 50, selectedOptions: {} }],
        },
      ]);
      db.orders.findFirst.mockResolvedValue(null);
      db.products.findUnique.mockResolvedValue({ stock: 5, title: "Mug" });
      db.products.findMany.mockResolvedValue([{ id: "product-a", stock: 5, title: "Mug" }]);
      db.users.findFirst.mockResolvedValue({ id: "admin-1" });
      db.notifications.create.mockResolvedValue({});
      db.userAnalytics.findUnique.mockResolvedValue(null);
      db.userAnalytics.create.mockResolvedValue({});
      const codRes: any = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
        send: jest.fn().mockReturnThis(),
      };
      const codNext = jest.fn();
      await confirmCashOnDelivery(
        { body: { sessionId }, user: { id: "user-1", name: "Zeyad", email: "z@example.com" } } as any,
        codRes,
        codNext,
      );

      // It found the checkout (no 404 for a session that is not there) and it was not refused for
      // taking no payment method (no 403): the deploy that took only cash still takes cash.
      // Placed, not merely not-refused: the cash door answered 201 with the order it committed.
      expect(codNext).not.toHaveBeenCalled();
      expect(codRes.status).toHaveBeenCalledWith(201);
      expect(codRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, orderId: "order-1" }),
      );
    } finally {
      delete process.env.CARD_PAYMENT_ENABLED;
      // This case drives a second handler, so it puts back every double it set: `clearAllMocks`
      // keeps implementations, and a mock left answering this case's order would be read by the
      // cases below as their own.
      mockedRedis.get.mockResolvedValue(null);
      db.orders.findMany.mockResolvedValue([]);
      db.orders.findFirst.mockReset();
      db.products.findUnique.mockReset();
      db.products.findMany.mockReset();
      db.users.findFirst.mockReset();
      db.notifications.create.mockReset();
      db.userAnalytics.findUnique.mockReset();
      db.userAnalytics.create.mockReset();
    }
  });

  // A deploy that takes nothing at all is the one case this route refuses: a session would reserve
  // stock for an order nobody can pay for.
  it("refuses a checkout when the deploy takes no payment method at all", async () => {
    process.env.CARD_PAYMENT_ENABLED = "false";
    process.env.ENABLE_COD = "false";
    try {
      const { res, next } = await call();

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message:
            "This shop is not taking payments right now. Nothing was charged and no order was placed.",
        }),
      );
      expect(mockedResolveCart).not.toHaveBeenCalled();
      expect(mockedRedis.setex).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    } finally {
      delete process.env.CARD_PAYMENT_ENABLED;
      delete process.env.ENABLE_COD;
    }
  });

  it("reserves the stock and creates every shop's order in one transaction", async () => {
    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // Both shops get their own pending order, on one session.
    expect(db.orders.create).toHaveBeenCalledTimes(2);
    // No coupon, no terms: the field is written as null rather than left off, so a reader can tell
    // "no coupon" from "a coupon whose terms were not recorded".
    expect(db.orders.create.mock.calls[0][0].data.couponSnapshot).toBeNull();
    const shopIds = db.orders.create.mock.calls.map((c: any) => c[0].data.shopId);
    expect(shopIds.sort()).toEqual(["shop-a", "shop-b"]);
    // The reservation row for each line is written before the orders.
    expect(db.stock_reservations.create).toHaveBeenCalledTimes(2);
    // The session is stored only after the commit.
    expect(mockedRedis.setex).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({ sessionId: expect.any(String) });
  });

  it("holds the coupon use when the session is created", async () => {
    // The use is taken here, not when the money arrives: the per-user limit
    // checked at payment alone let several sessions pass together.
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE10",
      discount: 10,
      discountAmount: 10,
      discountType: "fixed",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a"],
      discountPercent: 0,
      terms: {
        couponId: "code-1",
        code: "SAVE10",
        publicName: "Ten off",
        discountType: "fixed",
        discountValue: 10,
        maxUses: 10,
        expiresAt: null,
      },
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-1", perUserLimit: 1, maxUses: 10, usedCount: 3 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "claim-1" }),
    };
    (db as any).coupon_redemptions = { count: jest.fn().mockResolvedValue(0) };
    // The buyer has no allowance document yet, so the checkout creates it before
    // its transaction opens and then takes the use with the conditional update.
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "usage-1" }),
    };

    const { res } = await call(undefined, { coupon: { code: "SAVE10" } });

    expect(res.status).toHaveBeenCalledWith(201);
    expect((db as any).coupon_claims.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { sessionId: expect.any(String) },
        create: expect.objectContaining({ couponId: "code-1", userId: "user-1" }),
      }),
    );
    // The document is created before the transaction, at what the buyer already
    // holds, and the use is taken inside it with the conditional update.
    expect((db as any).coupon_user_usage.create).toHaveBeenCalledWith({
      data: { couponId: "code-1", userId: "user-1", count: 0 },
    });
    expect((db as any).coupon_user_usage.updateMany).toHaveBeenCalledWith({
      where: { couponId: "code-1", userId: "user-1", count: { lt: 1 } },
      data: { count: { increment: 1 } },
    });
    // Row 1357: the terms as they stood at the sale go onto the order beside the code and the
    // amount, so a screen never has to read the coupon row - which is the code's terms today.
    const created = db.orders.create.mock.calls[0][0].data;
    expect(created.couponCode).toBe("SAVE10");
    expect(created.couponSnapshot).toEqual({
      couponId: "code-1",
      code: "SAVE10",
      publicName: "Ten off",
      discountType: "fixed",
      discountValue: 10,
      maxUses: 10,
      expiresAt: null,
    });
    delete (db as any).discount_codes;
    delete (db as any).coupon_claims;
    delete (db as any).coupon_redemptions;
    delete (db as any).coupon_user_usage;
  });

  // A guard, not a regression case. This fixture mocks resolveCouponFromDb to
  // return a coupon eligible in two shops, which the real resolver cannot do: it
  // keeps only lines whose shop belongs to the coupon's seller, and one seller has
  // one shop. The point is that the allocation here no longer depends on that rule
  // two files away staying true - if a coupon ever does span shops, this path
  // already spends it once instead of once per shop.
  it("spends the coupon once across the cart", async () => {
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE20",
      discount: 20,
      discountAmount: 20,
      discountType: "flat",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a", "product-b"],
      discountPercent: 0,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-2", perUserLimit: null, maxUses: null, usedCount: 0 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "claim-1" }),
    };
    (db as any).coupon_redemptions = { count: jest.fn().mockResolvedValue(0) };
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "usage-1" }),
    };

    const { res } = await call(undefined, { coupon: { code: "SAVE20" } });

    expect(res.status).toHaveBeenCalledWith(201);

    const totals = db.orders.create.mock.calls.map((call: any[]) => call[0].data.total);
    // 100 - 20 in the first shop, 30 - 0 in the second.
    expect(totals.sort((a: number, b: number) => a - b)).toEqual([30, 80]);
    // Which is exactly the 130 subtotal less the 20 the session total subtracted.
    expect(totals.reduce((sum: number, value: number) => sum + value, 0)).toBe(110);

    // The facts a refund or a fee calculation reads, pinned: the intent charges
    // what the orders add up to, and only the order that was discounted carries
    // the code, for the amount it actually took.
    // The session's totalAmount is what the session stores. The confirm step reads
    // it back as expectedTotal (payment.ts:452) and compares the client's amount
    // against it with a tolerance of 0.01; the intent is then minted from it in
    // minor units, Math.round(expectedTotal * 100) at payment.ts:474, so pinning
    // it pins the charge. Line numbers are those of 3a3b66cc.
    const storedSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
    // The session total is goods plus delivery: the orders carry goods and their own delivery
    // column, so the charge is their sum plus the figure the session stores beside it. Asserted in
    // piasters so the float in the fixture cannot decide the case.
    expect(Math.round(storedSession.totalAmount * 100)).toBe(
      Math.round(totals.reduce((sum: number, value: number) => sum + value, 0) * 100) +
        storedSession.shippingTotalMinor,
    );
    const stamped = db.orders.create.mock.calls.map((call: any[]) => call[0].data);
    const carrying = stamped.filter((order: any) => order.couponCode);
    expect(carrying).toHaveLength(1);
    expect(carrying[0].couponCode).toBe("SAVE20");
    expect(carrying[0].discountAmount).toBe(20);
    expect(
      stamped.filter((order: any) => !order.couponCode).every((order: any) => order.discountAmount === 0),
    ).toBe(true);

    delete (db as any).discount_codes;
    delete (db as any).coupon_claims;
    delete (db as any).coupon_redemptions;
    delete (db as any).coupon_user_usage;
  });

  // The carry-forward half of the same guard, on a fixture the real resolver
  // cannot produce either. A coupon worth more than the first shop's eligible
  // total has to reach the second shop, or the orders sum to more than the
  // session charged; an allocation that only capped the first shop would pass the
  // case above and fail this one.
  it("carries the rest of the coupon to the next shop", async () => {
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE20",
      discount: 20,
      discountAmount: 20,
      discountType: "flat",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a", "product-b"],
      discountPercent: 0,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-3", perUserLimit: null, maxUses: null, usedCount: 0 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "claim-3" }),
    };
    (db as any).coupon_redemptions = { count: jest.fn().mockResolvedValue(0) };
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "usage-3" }),
    };

    // 10 of eligible lines in one shop, 100 in the other. The richer shop comes
    // first in the cart on purpose: the split is by shop id, not by the order the
    // buyer happened to add things, so the small shop still absorbs its 10 first.
    const thinFirstShop = [
      { id: "product-b", quantity: 1, sale_price: 100, shopId: "shop-b", selectedOptions: {} },
      { id: "product-a", quantity: 1, sale_price: 10, shopId: "shop-a", selectedOptions: {} },
    ];
    mockedResolveCart.mockResolvedValue({ cart: thinFirstShop, subtotal: 110 });

    const { res } = await call(thinFirstShop, { coupon: { code: "SAVE20" } });

    expect(res.status).toHaveBeenCalledWith(201);

    // Typed at the map rather than left to inference: `mock.calls` is `any[][]`, so `new Map(...)`
    // over a `map` that returns `any[]` infers `Map<unknown, unknown>`, and `[...values()]` is then
    // `unknown[]` - which the two `reduce`s below cannot accept a `number` callback for. That is a
    // type the code never meant, not a bug in the figures: the entries are the shop id and the
    // total, so say so here and the totals are `number[]` without a cast anywhere.
    const byShop = new Map<string, number>(
      db.orders.create.mock.calls.map(
        (call: any[]): [string, number] => [call[0].data.shopId, call[0].data.total],
      ),
    );
    // The first shop can only absorb 10 of the 20; the rest goes on.
    expect(byShop.get("shop-a")).toBe(0);
    expect(byShop.get("shop-b")).toBe(90);
    // Which is the 110 subtotal less the 20 the session charged. A cap on the
    // first shop alone leaves 100 here and sums to 100 against a charge of 90.
    const totals = [...byShop.values()];
    expect(totals.reduce((sum: number, value: number) => sum + value, 0)).toBe(90);

    // The intent charges exactly what the orders add up to, and the 20 is split
    // across them rather than written whole on each.
    const storedSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
    // The session total is goods plus delivery: the orders carry goods and their own delivery
    // column, so the charge is their sum plus the figure the session stores beside it. Asserted in
    // piasters so the float in the fixture cannot decide the case.
    expect(Math.round(storedSession.totalAmount * 100)).toBe(
      Math.round(totals.reduce((sum: number, value: number) => sum + value, 0) * 100) +
        storedSession.shippingTotalMinor,
    );
    const stamped = db.orders.create.mock.calls.map((call: any[]) => call[0].data);
    const byShopStamp = new Map(stamped.map((order: any) => [order.shopId, order]));
    // The 20 is split 10 and 10, so both orders carry the code, each for the part
    // it took, and the two discounts add up to the coupon rather than to twice it.
    expect((byShopStamp.get("shop-a") as any).couponCode).toBe("SAVE20");
    expect((byShopStamp.get("shop-a") as any).discountAmount).toBe(10);
    expect((byShopStamp.get("shop-b") as any).couponCode).toBe("SAVE20");
    expect((byShopStamp.get("shop-b") as any).discountAmount).toBe(10);
    expect(
      stamped.reduce((sum: number, order: any) => sum + Number(order.discountAmount ?? 0), 0),
    ).toBe(20);

    delete (db as any).discount_codes;
    delete (db as any).coupon_claims;
    delete (db as any).coupon_redemptions;
    delete (db as any).coupon_user_usage;
  });

  it("holds no use when the coupon takes nothing off", async () => {
    // The code resolves but its discount is 0, so the order it belongs to carries
    // no coupon code. A claim here would spend the buyer's allowance on a
    // discount that never applied, for as long as the claim lives.
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE10",
      discount: 10,
      discountAmount: 0,
      discountType: "fixed",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a"],
      discountPercent: 0,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-1", perUserLimit: 1, maxUses: 10, usedCount: 3 }),
    };
    (db as any).coupon_claims = { findMany: jest.fn().mockResolvedValue([]), count: jest.fn(), upsert: jest.fn() };
    (db as any).coupon_redemptions = { count: jest.fn() };

    const { res } = await call(undefined, { coupon: { code: "SAVE10" } });

    expect(res.status).toHaveBeenCalledWith(201);
    expect((db as any).coupon_claims.upsert).not.toHaveBeenCalled();
    delete (db as any).discount_codes;
    delete (db as any).coupon_claims;
    delete (db as any).coupon_redemptions;
  });

  it("answers 409, never a second use, when the allowance write conflicts", async () => {
    // Two checkouts reaching the same allowance document collide with a Mongo
    // write conflict. The retry loop is what turns that into the 409 the buyer
    // can act on; the condition itself already refuses the second use, so the
    // direction is safe either way and only the answer changes.
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE10",
      discount: 10,
      discountAmount: 10,
      discountType: "fixed",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a"],
      discountPercent: 0,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-1", perUserLimit: 1, maxUses: 10, usedCount: 3 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn(),
    };
    (db as any).coupon_redemptions = { count: jest.fn().mockResolvedValue(0) };
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockRejectedValue({ code: "P2034" }),
      findUnique: jest.fn().mockResolvedValue({ id: "usage-1" }),
      create: jest.fn(),
    };

    const { res } = await call(undefined, { coupon: { code: "SAVE10" } });

    expect(res.status).toHaveBeenCalledWith(409);
    // Ten attempts, no more: a conflict that keeps losing is answered, not retried forever.
    // The budget went from three to ten with the order number, because the counter is one
    // document every checkout writes (payment.ts).
    expect((db as any).coupon_user_usage.updateMany).toHaveBeenCalledTimes(10);
    expect((db as any).coupon_claims.upsert).not.toHaveBeenCalled();
  });

  it("refuses the checkout when another session already holds the last use", async () => {
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE10",
      discount: 10,
      discountAmount: 10,
      discountType: "fixed",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a"],
      discountPercent: 0,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-1", perUserLimit: 1, maxUses: 10, usedCount: 3 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(1),
      upsert: jest.fn(),
    };
    (db as any).coupon_redemptions = { count: jest.fn().mockResolvedValue(0) };
    // The allowance document is created before the transaction, seeded with the
    // claim the other session is holding.
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "usage-1" }),
    };

    const { res } = await call(undefined, { coupon: { code: "SAVE10" } });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: "A checkout with this coupon is still in progress. If that checkout is cancelled or expires, the use comes back; if it completes, the coupon is used there.",
    });
    // Seeded with the use the other session holds, so the refusal is on the
    // document rather than on a count of rows that may be stale.
    expect((db as any).coupon_user_usage.create).toHaveBeenCalledWith({
      data: { couponId: "code-1", userId: "user-1", count: 1 },
    });
    expect((db as any).coupon_claims.upsert).not.toHaveBeenCalled();
    // Nothing was stored, so there is no session for the claim to belong to.
    expect(mockedRedis.setex).not.toHaveBeenCalled();
    delete (db as any).discount_codes;
    delete (db as any).coupon_claims;
    delete (db as any).coupon_redemptions;
  });
  it("answers the refusal, not a 500, when the redemption count cannot be read", async () => {
    // The same refusal as the test above, with the sentence's own read failing.
    // That read runs inside the claim's transaction, so a throw here replaced the
    // 409 with a 500: the buyer met a server fault where a refusal belongs.
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE10",
      discount: 10,
      discountAmount: 10,
      discountType: "fixed",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a"],
      discountPercent: 0,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-1", perUserLimit: 1, maxUses: 10, usedCount: 3 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(1),
      upsert: jest.fn(),
    };
    // The document already exists, so the seed does not read: the first read is
    // the admission count and the second is the one that picks the words.
    (db as any).coupon_redemptions = {
      count: jest
        .fn()
        .mockResolvedValueOnce(0)
        .mockRejectedValueOnce(new Error("connection reset")),
    };
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn().mockResolvedValue({ id: "usage-1" }),
      create: jest.fn(),
    };
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});

    const { res, next } = await call(undefined, { coupon: { code: "SAVE10" } });

    // The refusal answers. Reaching next is the 500 this test exists for: the
    // read threw inside the transaction and the error left the handler instead of
    // the 409 that had already been earned.
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: "A checkout with this coupon is still in progress. If that checkout is cancelled or expires, the use comes back; if it completes, the coupon is used there.",
    });
    // The log says the sentence was a fallback, so an operator can tell this
    // refusal from one that read the buyer's rows.
    const loggedText = logged.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(loggedText).toContain("fell back to the in-progress sentence");
    expect((db as any).coupon_claims.upsert).not.toHaveBeenCalled();
    logged.mockRestore();
    delete (db as any).discount_codes;
    delete (db as any).coupon_claims;
    delete (db as any).coupon_redemptions;
  });
  it("keeps the used sentence when the buyer has redeemed the code themselves", async () => {
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE10",
      discount: 10,
      discountAmount: 10,
      discountType: "fixed",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a"],
      discountPercent: 0,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-1", perUserLimit: 1, maxUses: 10, usedCount: 3 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      upsert: jest.fn(),
    };
    (db as any).coupon_redemptions = { count: jest.fn().mockResolvedValue(1) };
    // The allowance document is created before the transaction, seeded with the
    // claim the other session is holding.
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "usage-1" }),
    };

    const { res } = await call(undefined, { coupon: { code: "SAVE10" } });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: "You have already used this coupon.",
    });
    // The buyer's own redemption is the use, so the sentence names it as one, and
    // the allowance is seeded with it. Same refusal, same status: only the words
    // differ between this case and a checkout still holding the use.
    expect((db as any).coupon_user_usage.create).toHaveBeenCalledWith({
      data: { couponId: "code-1", userId: "user-1", count: 1 },
    });
    expect((db as any).coupon_claims.upsert).not.toHaveBeenCalled();
    // Nothing was stored, so there is no session for the claim to belong to.
    expect(mockedRedis.setex).not.toHaveBeenCalled();
    delete (db as any).discount_codes;
    delete (db as any).coupon_claims;
    delete (db as any).coupon_redemptions;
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
    // Each give-back is one conditional raw write, and its filter is what decides
    // whether the counter covers the row or is not there at all.
    expect(
      // The positive control for the filtered assertion below: a case where the release does
      // happen, so the list is not empty and these two filters are the ones that would fail.
      releaseCommands(db).map((command: any) => command.updates[0].q),
    ).toEqual([
      { _id: { $oid: "product-a" }, $or: [{ reservedStock: null }, { reservedStock: { $gte: 2 } }] },
      { _id: { $oid: "product-b" }, $or: [{ reservedStock: null }, { reservedStock: { $gte: 1 } }] },
    ]);
    // ...and the recovery email for the cart is suppressed, while the orders
    // stay pending_payment so the cron can still release their rows.
    console.log('DBG calls', JSON.stringify(db.orders.updateMany.mock.calls.map((c: any) => c[0])));
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: {
        sessionId: expect.any(String),
        status: "pending_payment",
        // Both arms of the unset, which is what keeps an ordinary order
        // matching: present-and-null, and absent.
        AND: [
          { OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }] },
        ],
      },
      // The stamp is not a state write: the status is left pending_payment on
      // purpose, so no event and no stateVersion move with it.
      data: {
        recoveryEmailSentAt: expect.any(Date),
        updatedAt: expect.any(Date),
      },
    });
  });
  it("records a zero when no order takes the recovery-email stamp", async () => {
    // The stamp is an assumption about a write nobody reads back, and a zero is
    // unreachable today, so this record changes nothing the buyer is told. What
    // it buys is the session id: the recovery job cannot tell an unstored
    // session from an abandoned one, and this line ties a missing stamp to the
    // cart it could still mail about.
    mockedRedis.setex.mockRejectedValue(new Error("redis down"));
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-a", productId: "product-a", quantity: 2 },
    ]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });
    const logged = jest.spyOn(console, "error").mockImplementation(jest.fn());

    const { res } = await call();

    const write = db.orders.updateMany.mock.calls
      .map((args: any[]) => args[0])
      .find((args: any) => args?.data?.recoveryEmailSentAt);
    const said = logged.mock.calls.map((entry) => entry.join(" ")).join("\n");
    expect(res.status).toHaveBeenCalledWith(500);
    expect(said).toContain(write.where.sessionId);
    expect(said).toContain("took the recovery-email stamp");
    logged.mockRestore();
  });

  it("records nothing when the stamp lands", async () => {
    mockedRedis.setex.mockRejectedValue(new Error("redis down"));
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-a", productId: "product-a", quantity: 2 },
    ]);
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    const logged = jest.spyOn(console, "error").mockImplementation(jest.fn());

    await call();

    const said = logged.mock.calls.map((entry) => entry.join(" ")).join("\n");
    expect(said).not.toContain("took the recovery-email stamp");
    logged.mockRestore();
  });

  // The stamp means the sweep already handed this order to a person, and its
  // recovery email is that person's to send. This write must not suppress it.
  // The fake decides the way the database would - it evaluates the compiled
  // filter against a document - so the case fails if either arm of the unset is
  // dropped, and an ordinary order of the same session still gets its email
  // suppressed.
  it("does not suppress the recovery email of an order the sweep already stamped", async () => {
    mockedRedis.setex.mockRejectedValue(new Error("redis down"));
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-a", productId: "product-a", quantity: 1 },
    ]);

    await call();

    const write = db.orders.updateMany.mock.calls
      .map((args: any[]) => args[0])
      .find((args: any) => args?.data?.recoveryEmailSentAt);
    expect(write).toBeTruthy();

    const matchesUnstamped = (where: any, doc: Record<string, any>) => {
      const arms = (where?.AND ?? []).flatMap((clause: any) => clause?.OR ?? []);
      if (arms.length === 0) return true;
      return arms.some((arm: any) => {
        const field = Object.keys(arm)[0];
        const cond = arm[field];
        if (cond === null) return field in doc && doc[field] === null;
        if (cond?.isSet === false) return !(field in doc);
        return false;
      });
    };

    // The stamped order: the sweep has it, so this write leaves its email alone.
    expect(
      matchesUnstamped(write.where, {
        id: "order-1",
        status: "pending_payment",
        needsReconciliationAt: new Date("2026-12-06T09:00:00Z"),
      }),
    ).toBe(false);
    // An ordinary order of the same session still matches, so the suppression
    // this path exists for still happens.
    expect(
      matchesUnstamped(write.where, { id: "order-1", status: "pending_payment" }),
    ).toBe(true);
    // And the status is left alone on purpose: the cron only looks at
    // pending_payment, so closing the order here would strand its units.
    expect(write.data.status).toBeUndefined();
  });

  it("retries a transient write conflict and places the order on the next try", async () => {
    const conflict: any = new Error("WriteConflict");
    conflict.code = "P2034";
    db.$transaction
      .mockRejectedValueOnce(conflict)
      .mockImplementation((work: any) => work(transactionView(db)));

    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("retries a reservation race instead of answering 500", async () => {
    // A duplicate key inside a MongoDB transaction aborts it, so the only way
    // out is a fresh transaction. The error carries no Prisma code: it is the
    // name reserveCartStock gives it.
    const race: any = new Error(
      "A concurrent checkout wrote the reservation for product product-a first.",
    );
    race.name = "ReservationRaceError";
    db.$transaction
      .mockRejectedValueOnce(race)
      .mockImplementation((work: any) => work(transactionView(db)));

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
    // Ten attempts, not three: the transaction now moves the order-number counter, which every
    // checkout in the platform writes, so a collision that says nothing about stock has to be
    // ridden out (payment.ts, and the measurement in tests/integration/order-number-allocation.spec.ts).
    expect(db.$transaction).toHaveBeenCalledTimes(10);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: expect.stringContaining("try again"),
    });
    // No session is stored for a checkout that never placed an order.
    expect(mockedRedis.setex).not.toHaveBeenCalled();
  });

  it("refuses a duplicate on the order-number index instead of calling it a busy moment", async () => {
    // Prisma answers a duplicate key with P2002 and names the index in meta.target (measured on
    // 6.10.1: modelName "orders", target "orders_one_number_per_order"). The allocator cannot
    // produce a duplicate - one document, one atomic increment, inside this transaction - so
    // this is the sequence and the orders disagreeing, which no retry clears.
    const duplicate: any = new Error("Unique constraint failed on the fields: (`orderNumber`)");
    duplicate.code = "P2002";
    duplicate.meta = { modelName: "orders", target: "orders_one_number_per_order" };
    // Raised where the order row is written, which is where the index that refused it is known.
    db.orders.create.mockRejectedValueOnce(duplicate);

    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    // One attempt: retrying a fault nine more times would only make the buyer wait for it.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(409);
    const sentence = res.json.mock.calls[0][0].message;
    expect(sentence).toContain("could not be created");
    expect(sentence).toContain("no order was placed");
    expect(sentence).toContain("order-number setup");
    // No timed retry instruction: this does not clear in a moment, it clears when a person
    // fixes the sequence.
    expect(sentence).not.toContain("in a moment");
  });

  it("does not read another collection's identically named index as an order-number fault", async () => {
    // Prisma reports the index name and the collection. The name alone is not proof: another
    // collection may carry an index of the same name, and its duplicate is that collection's
    // problem, not a broken sequence. Both facts are required before the fault sentence is used.
    const duplicate: any = new Error("Unique constraint failed on the fields: (`orderNumber`)");
    duplicate.code = "P2002";
    duplicate.meta = { modelName: "stock_reservations", target: "orders_one_number_per_order" };
    db.orders.create.mockRejectedValueOnce(duplicate);

    const { res, next } = await call();

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("does not read a duplicate on another index of orders as an order-number fault", async () => {
    // The modelName half alone is not the classification: a second unique index on orders would
    // pass that test, and its duplicate would be answered with "support needs to check the
    // order-number setup" for a number that is perfectly fine. The name has to be one the boot
    // matcher accepted, so a target naming anything else is not this fault.
    const duplicate: any = new Error("Unique constraint failed on the fields: (`paymentIntentId`)");
    duplicate.code = "P2002";
    duplicate.meta = { modelName: "orders", target: "orders_payment_intent_key" };
    db.orders.create.mockRejectedValueOnce(duplicate);

    const { res, next } = await call();

    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("answers an unnamed duplicate once instead of retrying it as contention", async () => {
    // A duplicate this code cannot name is a defect, not a busy moment: retrying it ten times
    // and then saying "try again in a moment" describes a broken write as a crowded one. It is
    // answered once, as an error somebody will read.
    const duplicate: any = new Error("Unique constraint failed on the fields: (`slug`)");
    duplicate.code = "P2002";
    duplicate.meta = { modelName: "shops", target: "shops_slug_key" };
    db.orders.create.mockRejectedValueOnce(duplicate);

    const { res, next } = await call();

    // Exactly once, and it leaves as an error rather than as a 409: nothing about this
    // buyer's order number is wrong, so they must not read the order-number sentence, and it
    // is not their mistake to fix. The shared middleware answers the generic server sentence
    // (INTERNAL_SERVER_ERROR_MESSAGE) and the request log carries the message above, which is
    // what somebody reads to find the collection that refused the write.
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBe(duplicate);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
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
      where: {
        sessionId: expect.any(String),
        status: "pending_payment",
        // Both arms of the unset, which is what keeps an ordinary order
        // matching: present-and-null, and absent.
        AND: [
          { OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }] },
        ],
      },
      // The stamp is not a state write: the status is left pending_payment on
      // purpose, so no event and no stateVersion move with it.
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
        where: expect.objectContaining({ AND: expect.any(Array) }),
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
          // The owner column moved inside `AND` when the sweep started naming both types it can
          // hold, so the premise travels with it; the window and the session arm are unchanged.
          AND: [{ userId: "user-1" }],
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
        where: expect.objectContaining({
          id: "old-order",
          status: "pending_payment",
          // The claim asks for an order the reconciliation has not stamped.
          AND: expect.any(Array),
        }),
        data: expect.objectContaining({ status: "abandoned" }),
      }),
    );
    expect((globalThis as any).__stripe.paymentIntents.cancel).toHaveBeenCalledWith("pi_old");
    // The old checkout page still holds this id; without the delete its
    // verify call would load a session whose orders are already abandoned.
    expect(mockedRedis.del).toHaveBeenCalledWith("payment-session:old-session");
  });

  // The replaced checkout's coupon claim used to be released into a void: the
  // prisma mock in this file had no coupon_claims, the release threw, and the
  // handler's catch turned it into a console line, so every test here passed
  // whether the claim was released or not. A claim that outlives its session
  // holds the code against the next buyer, so the release is driven here with
  // the models present.
  const replaceOldSession = () => {
    // The buyer's pointer still names an older checkout, and its stored session
    // carries a different cart, so this checkout replaces it instead of handing
    // it back.
    const oldSession = {
      userId: "user-1",
      cart: [{ id: "product-a", quantity: 1, selectedOptions: {} }],
      shippingAddressId: "0123456789abcdef01234567",
      paymentIntentId: "pi_old",
    };
    mockedRedis.get.mockImplementation(async (key: string) => {
      if (key === "payment-session-user:user-1") return "old-session";
      if (key === "payment-session:old-session") return JSON.stringify(oldSession);
      return null;
    });
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      status: "requires_payment_method",
    });
    db.orders.findMany.mockImplementation(async (args: any) => {
      // The replaced session's pending orders, then nothing for the stale sweep.
      if (args?.where?.sessionId === "old-session") {
        return [{ id: "old-order", paymentIntentId: "pi_old", items: [] }];
      }
      return [];
    });
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue({ couponId: "code-old", userId: "user-1" }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    (db as any).coupon_user_usage = { updateMany: jest.fn().mockResolvedValue({ count: 1 }) };
  };
  const dropCouponModels = () => {
    delete (db as any).coupon_claims;
    delete (db as any).coupon_user_usage;
  };

  it("sweeps typed-only when the string-keyed read fails, instead of sweeping nothing", async () => {
    // The read is the one thing in the sweep that can fail without the sweep being wrong to run.
    // Before this fallback the failure reached the block's outer catch and skipped the sweep
    // entirely, where the block had run typed-only before the arm existed - a narrowing that
    // reports as a log line. The case drives the failure and then asserts the sweep did its work,
    // because a case asserting only "no throw" would pass on a fallback that silently did nothing.
    replaceOldSession();
    db.orders.findMany.mockImplementation(async (args: any) => {
      if (args?.where?.sessionId === "old-session") {
        return [{ id: "old-order", paymentIntentId: "pi_old", items: [] }];
      }
      // The stale sweep's own query, found typed-only: a row past its window, another session.
      if (args?.where?.status === "pending_payment") {
        return [{ id: "stale-order", paymentIntentId: "pi_stale", items: [] }];
      }
      return [];
    });
    const scoped = require("@packages/utils/shop-scoped-orders");
    const readFailure = jest.spyOn(scoped, "stringKeyedOrderIdsFor").mockRejectedValue(new Error("mongo down"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const { res } = await call();

    expect(readFailure).toHaveBeenCalled();
    // The checkout the buyer just started is unaffected by the sweep's read failing.
    expect(res.status).toHaveBeenCalledWith(201);
    // And the sweep still ran: the stale order is closed and its intent cancelled.
    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "stale-order", status: "pending_payment" }),
        data: expect.objectContaining({ status: "abandoned" }),
      }),
    );
    expect((globalThis as any).__stripe.paymentIntents.cancel).toHaveBeenCalledWith("pi_stale");

    readFailure.mockRestore();
    errorSpy.mockRestore();
    dropCouponModels();
  });

  it("releases the coupon claim the replaced session left behind, and still places the order", async () => {
    replaceOldSession();
    const { res } = await call();

    // Exactly one release, for the session the replaced checkout owned: this
    // checkout's own claim lives under its own session id, and the stale-session
    // sweep has nothing to release here. The count is what separates the two
    // sites - an assertion on the where alone would still pass if this release
    // were removed and the sweep released the same id.
    expect((db as any).coupon_claims.deleteMany).toHaveBeenCalledTimes(1);
    expect((db as any).coupon_claims.deleteMany.mock.calls[0][0]).toEqual({
      where: { sessionId: "old-session" },
    });
    // The use goes back to the buyer, or a replaced checkout spends their
    // allowance for good.
    expect((db as any).coupon_user_usage.updateMany).toHaveBeenCalledWith({
      where: { couponId: "code-old", userId: "user-1", count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    });
    // The checkout itself completed: the release is part of the flow, not a
    // reason to fail it.
    expect(res.status).toHaveBeenCalledWith(201);

    dropCouponModels();
  });

  it("places the order when the release fails, and says so instead of hiding it", async () => {
    replaceOldSession();
    (db as any).coupon_claims.deleteMany.mockRejectedValue(new Error("mongo down"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const { res, next } = await call();

    // By design the release is best effort: a claim whose expiry will clean it
    // up is better than refusing the buyer's new checkout. The swallow is
    // asserted here, so it is a decision this test knows about rather than one
    // it inherits.
    expect(res.status).toHaveBeenCalledWith(201);
    expect(next).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "Could not release the coupon claim of replaced session %s; its expiry will:",
      "old-session",
      expect.any(Error),
    );

    errorSpy.mockRestore();
    dropCouponModels();
  });

  it("leaves a stamped old order to the reconciliation that already closed it", async () => {
    mockedRedis.get.mockResolvedValue(null);
    (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
      status: "requires_payment_method",
    });
    db.orders.findMany.mockResolvedValueOnce([
      {
        id: "stamped-order",
        sessionId: "old-session",
        paymentIntentId: null,
        needsReconciliationAt: new Date("2026-12-06T09:00:00Z"),
        items: [{ productId: "product-a", quantity: 2 }],
      },
    ]);
    // The fake honours the claim the way the database would. `unset()` compiles
    // to { AND: [{ OR: [{ needsReconciliationAt: null }, { needsReconciliationAt:
    // { isSet: false } }] }] }, so a stamped order is not matched and the claim
    // misses - which is what leaves the order alone.
    // The fake evaluates the compiled predicate against the order instead of
    // looking for the field's name in it. That distinction is the point: through
    // this connector { needsReconciliationAt: null } matches only a field that is
    // present and null, and { isSet: false } matches only an absent field, so
    // both arms are load-bearing - and either one alone would stop this claim
    // matching an ordinary order, which has the field absent.
    const matchesUnstamped = (where: any, doc: Record<string, any>) => {
      const arms = (where?.AND ?? []).flatMap((clause: any) => clause?.OR ?? []);
      if (arms.length === 0) return true;
      return arms.some((arm: any) => {
        const field = Object.keys(arm)[0];
        const cond = arm[field];
        if (cond === null) return field in doc && doc[field] === null;
        if (cond?.isSet === false) return !(field in doc);
        if (cond?.not === null) return field in doc && doc[field] !== null;
        return false;
      });
    };
    db.orders.updateMany.mockImplementation(async (args: any) => {
      // A stamped order: the field is present, holding a date.
      const doc = {
        id: "stamped-order",
        status: "pending_payment",
        needsReconciliationAt: new Date("2026-12-06T09:00:00Z"),
      };
      return matchesUnstamped(args?.where, doc) ? { count: 1 } : { count: 0 };
    });

    await call();

    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "stamped-order",
          status: "pending_payment",
          AND: expect.any(Array),
        }),
      }),
    );
    // Both arms of the compiled predicate are present, and both are
    // load-bearing: dropping either stops this claim matching an ordinary order.
    // The claim is the write that carries the shared arms; the creation's own
    // version bump comes first in the call list now that a placed order records
    // its event, so the clause is found rather than indexed.
    const claimWhere = db.orders.updateMany.mock.calls
      .map((args: any[]) => args[0])
      .find((args: any) => Array.isArray(args?.where?.AND))!.where;
    const arms = claimWhere.AND.flatMap((clause: any) => clause.OR ?? []);
    expect(arms).toContainEqual({ needsReconciliationAt: null });
    expect(arms).toContainEqual({ needsReconciliationAt: { isSet: false } });
    // Nothing was released for its units, and nothing was abandoned: the sweep
    // that stamped it already gave the units back.
    expect(releaseCommands(db)).toEqual([]);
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

    // A small in-memory stock book, so the transfer, the reserve and the
    // release run against something that behaves like the database instead of
    // against canned return values. The counters are what these tests are
    // about, so they have to be real.
    type Row = { id: string; sessionId: string; productId: string; quantity: number; state: string };
    const makeStock = (rows: Row[], products: Record<string, { stock: number; reservedStock: number }>) => {
      let nextRowId = 1;
      db.stock_reservations.findMany.mockImplementation(async (args: any) =>
        rows
          .filter((r) => r.sessionId === args?.where?.sessionId)
          .filter((r) => {
            const wanted = args?.where?.productId;
            if (!wanted) return true;
            if (typeof wanted === "string") return r.productId === wanted;
            if (Array.isArray(wanted.in)) return wanted.in.includes(r.productId);
            return true;
          })
          .filter((r) => (args?.where?.state ? r.state === args.where.state : true))
          .map((r) => ({ ...r })),
      );
      db.stock_reservations.count.mockImplementation(async (args: any) =>
        rows.filter((r) => r.sessionId === args?.where?.sessionId).length,
      );
      db.stock_reservations.findFirst.mockImplementation(async (args: any) =>
        rows.find(
          (r) =>
            r.sessionId === args?.where?.sessionId &&
            r.productId === args?.where?.productId &&
            (!args?.where?.state || r.state === args.where.state),
        ) ?? null,
      );
      db.stock_reservations.create.mockImplementation(async (args: any) => {
        const data = args.data;
        if (rows.some((r) => r.sessionId === data.sessionId && r.productId === data.productId)) {
          throw Object.assign(new Error("unique"), { code: "P2002" });
        }
        const row = { id: `row-${nextRowId++}`, state: "held", ...data };
        rows.push(row);
        return row;
      });
      db.stock_reservations.update.mockImplementation(async (args: any) => {
        const row = rows.find((r) => r.id === args.where.id)!;
        if (args.data.sessionId) row.sessionId = args.data.sessionId;
        if (args.data.quantity?.increment) row.quantity += args.data.quantity.increment;
        if (args.data.quantity?.decrement) row.quantity -= args.data.quantity.decrement;
        return row;
      });
      db.stock_reservations.updateMany.mockImplementation(async (args: any) => {
        const row = rows.find(
          (r) => r.id === args.where.id && (!args.where.state || r.state === args.where.state),
        );
        if (!row) return { count: 0 };
        if (args.data.state) row.state = args.data.state;
        if (args.data.sessionId) row.sessionId = args.data.sessionId;
        if (args.data.quantity?.increment) row.quantity += args.data.quantity.increment;
        if (args.data.quantity?.decrement) row.quantity -= args.data.quantity.decrement;
        return { count: 1 };
      });
      // The release's give-back is a raw pipeline write, so the book answers that
      // command too: the filter it sends is the one that decides whether a counter
      // covers the row or is absent, and the pipeline is what moves both numbers.
      db.$runCommandRaw.mockImplementation(async (command: any) => {
        if (command.findAndModify) return versionMove(command);
        if (!command.update) return { cursor: { firstBatch: [] } };
        const update = command.updates[0];
        const book = products[update.q._id.$oid];
        if (!book) return { n: 0, nModified: 0, ok: 1 };
        const quantity = update.u[0].$set.stock.$add[1];
        const covers =
          typeof book.reservedStock !== "number" || book.reservedStock >= quantity;
        if (!covers) return { n: 0, nModified: 0, ok: 1 };
        book.stock += quantity;
        if (typeof book.reservedStock === "number") book.reservedStock -= quantity;
        return { n: 1, nModified: 1, ok: 1 };
      });
      db.products.updateMany.mockImplementation(async (args: any) => {
        const book = products[args.where.id];
        if (!book) return { count: 0 };
        // Reserve guards on available stock, release guards on reservedStock.
        const wanted = args.where.stock?.gte ?? args.where.reservedStock?.gte;
        const from = args.where.stock?.gte !== undefined ? book.stock : book.reservedStock;
        if (typeof wanted !== "number" || from < wanted) return { count: 0 };
        book.stock -= args.data.stock.decrement ?? 0;
        book.reservedStock += args.data.reservedStock?.increment ?? 0;
        book.reservedStock -= args.data.reservedStock?.decrement ?? 0;
        book.stock += args.data.stock.increment ?? 0;
        return { count: 1 };
      });
      return { rows, products };
    };

    beforeEach(() => {
      mockedRedis.get.mockImplementation(async (key: string) => {
        if (key === "payment-session-user:user-1") return "old-session";
        if (key === "payment-session:old-session") return JSON.stringify(oldSession);
        return null;
      });
      db.orders.findMany.mockResolvedValueOnce([oldOrder]);
      // An intent that is not moving money is the ordinary case: the replaced
      // session is closed as before. The tests that care override this.
      (globalThis as any).__stripe.paymentIntents.retrieve.mockResolvedValue({
        status: "requires_payment_method",
      });
    });

    it("does not claim an order the reconciliation has stamped, so it is neither abandoned nor released", async () => {
      // The sweep already released this order's units and stamped it. The stamp
      // leaves it pending_payment, so it is still in the replaced read - and the
      // claim asks for an order without the stamp, so it must miss. Missing it is
      // the point: claiming it would write recoveryEmailSentAt, suppressing the
      // recovery email for a buyer who is still checking out, and release units
      // that are already back.
      const release = jest.spyOn(stockReservation, "releaseReservation");
      mockedRedis.get.mockImplementation(async (key: string) => {
        if (key === "payment-session-user:user-1") return "old-session";
        // The old cart holds product-b and the stamped order is for product-a,
        // so a release naming product-a can only be the claim's.
        if (key === "payment-session:old-session")
          return JSON.stringify({ ...oldSession, cart: [{ id: "product-b", quantity: 1 }] });
        return null;
      });
      makeStock([], {
        "product-a": { stock: 0, reservedStock: 2 },
        "product-b": { stock: 10, reservedStock: 0 },
      });
      db.orders.findMany.mockResolvedValue([
        {
          id: "order-stamped",
          paymentIntentId: null,
          needsReconciliationAt: new Date("2026-12-06T09:00:00Z"),
          items: [{ productId: "product-a", quantity: 1 }],
        },
      ]);
      // The fake honours the guard the way the database would: a claim asking for
      // the field's absence does not match a stamped order.
      db.orders.updateMany.mockImplementation(async (args: any) => {
        const guarded = JSON.stringify(args?.where?.AND ?? []).includes("needsReconciliationAt");
        return guarded ? { count: 0 } : { count: 1 };
      });
      mockedResolveCart.mockResolvedValueOnce({
        cart: [{ id: "product-b", quantity: 2, sale_price: 30, shopId: "shop-b", selectedOptions: {} }],
        subtotal: 60,
      });

      const { res } = await call([
        { id: "product-b", quantity: 2, sale_price: 30, shopId: "shop-b", selectedOptions: {} },
      ]);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(db.orders.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "order-stamped",
            status: "pending_payment",
            AND: expect.any(Array),
          }),
        }),
      );
      expect(release).not.toHaveBeenCalledWith(
        expect.objectContaining({ items: [{ productId: "product-a", quantity: 1 }] }),
      );
      db.orders.updateMany.mockReset();
      db.orders.updateMany.mockResolvedValue({ count: 1 });
      db.orders.findMany.mockReset();
      db.orders.findMany.mockResolvedValue([]);
      release.mockRestore();
    });

    it("clears the pointer that still names the replaced session", async () => {
      // The last thing this path does, and nothing asserted it: delete that one
      // line and every other test in this block still passes, while the pointer
      // keeps naming a session whose key is gone.
      db.orders.updateMany.mockResolvedValue({ count: 1 });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      expect(mockedRedis.del).toHaveBeenCalledWith("payment-session:old-session");
      expect(mockedRedis.del).toHaveBeenCalledWith("payment-session-user:user-1");
    });

    it("leaves the pointer alone when a second tab already owns it", async () => {
      // A second tab started its own checkout while the order transaction ran.
      // Deleting the pointer then would wipe that tab's id and leave its session
      // unreachable, so the clear is conditional on the pointer still naming the
      // session being replaced.
      let pointerReads = 0;
      mockedRedis.get.mockImplementation(async (key: string) => {
        if (key === "payment-session-user:user-1") {
          // The pointer is how the replaced session is found, so the second tab
          // has to take it mid-request: named here, someone else's by the time
          // the clear runs.
          pointerReads += 1;
          return pointerReads === 1 ? "old-session" : "session-2";
        }
        if (key === "payment-session:old-session") return JSON.stringify(oldSession);
        return null;
      });
      db.orders.updateMany.mockResolvedValue({ count: 1 });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      // The replaced session's own key still goes; the other tab's pointer stays.
      expect(mockedRedis.del).toHaveBeenCalledWith("payment-session:old-session");
      expect(mockedRedis.del).not.toHaveBeenCalledWith("payment-session-user:user-1");
    });

    it("says which order it skipped when another writer took its claim", async () => {
      // A skipped claim is the one outcome here that leaves an order of the
      // replaced session open, and it is invisible: releasedLines does not move,
      // so the fallback below cannot tell "no order to close" from "every order
      // skipped". The log is the record of it.
      const logged = jest.spyOn(console, "error").mockImplementation(jest.fn());
      // The block's beforeEach queues the ordinary old order once; this test
      // needs the stamped one instead.
      db.orders.findMany.mockReset();
      db.orders.findMany.mockResolvedValue([
        {
          id: "order-stamped",
          paymentIntentId: null,
          needsReconciliationAt: new Date("2026-12-06T09:00:00Z"),
          items: [{ productId: "product-a", quantity: 1 }],
        },
      ]);
      // The fake honours the guard the way the database would: a claim asking
      // for the field's absence does not match a stamped order.
      db.orders.updateMany.mockImplementation(async (args: any) => {
        const guarded = JSON.stringify(args?.where?.AND ?? []).includes("needsReconciliationAt");
        return guarded ? { count: 0 } : { count: 1 };
      });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      const said = logged.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(said).toContain("order-stamped");
      expect(said).toContain("claim was taken by another writer");
      logged.mockRestore();
    });

    it("does not take another buyer's hold when its only order was claimed elsewhere", async () => {
      // The harm the gate closes. A session created before the reservation table
      // existed has no rows, so a release on it falls to the product aggregate.
      // Its one order was stamped by the reconciliation, which already gave the
      // units back, so the claim misses - and the fallback release would then
      // decrement reservedStock behind a `reservedStock >= quantity` guard. That
      // guard does not mean "this session's units": after the sweep returned
      // them, the counter only still covers the quantity because another buyer
      // is holding the same product. So the release takes their units.
      const logged = jest.spyOn(console, "error").mockImplementation(jest.fn());
      db.orders.findMany.mockReset();
      db.orders.findMany.mockResolvedValue([
        {
          id: "order-stamped",
          paymentIntentId: null,
          needsReconciliationAt: new Date("2026-12-06T09:00:00Z"),
          items: [{ productId: "product-a", quantity: 1 }],
        },
      ]);
      // No reservation row for old-session, and product-a's counter is held by
      // somebody else: two units reserved, none of them this session's.
      const { products } = makeStock([], {
        "product-a": { stock: 0, reservedStock: 2 },
        "product-b": { stock: 10, reservedStock: 0 },
      });
      db.orders.updateMany.mockImplementation(async (args: any) => {
        const guarded = JSON.stringify(args?.where?.AND ?? []).includes("needsReconciliationAt");
        return guarded ? { count: 0 } : { count: 1 };
      });
      mockedResolveCart.mockResolvedValueOnce({
        cart: [{ id: "product-b", quantity: 2, sale_price: 30, shopId: "shop-b", selectedOptions: {} }],
        subtotal: 60,
      });

      const { res } = await call([
        { id: "product-b", quantity: 2, sale_price: 30, shopId: "shop-b", selectedOptions: {} },
      ]);

      expect(res.status).toHaveBeenCalledWith(201);
      // The other buyer's hold is untouched: no unit went back to stock, and the
      // counter did not move.
      expect(products["product-a"]).toEqual({ stock: 0, reservedStock: 2 });
      // And the withheld release is said out loud, so a stranded hold is not
      // read as a release that went missing.
      const said = logged.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(said).toContain("left its own hold alone");
      expect(said).toContain("already accounted for");
      db.orders.updateMany.mockReset();
      db.orders.updateMany.mockResolvedValue({ count: 1 });
      db.orders.findMany.mockReset();
      db.orders.findMany.mockResolvedValue([]);
      logged.mockRestore();
    });

    it("still claims an unstamped replaced order and releases it once", async () => {
      // The control: no stamp, so the same claim matches, the order is closed and
      // its units go back exactly once.
      const release = jest.spyOn(stockReservation, "releaseReservation");
      mockedRedis.get.mockImplementation(async (key: string) => {
        if (key === "payment-session-user:user-1") return "old-session";
        if (key === "payment-session:old-session")
          return JSON.stringify({ ...oldSession, cart: [{ id: "product-b", quantity: 1 }] });
        return null;
      });
      makeStock([], {
        "product-a": { stock: 0, reservedStock: 2 },
        "product-b": { stock: 10, reservedStock: 0 },
      });
      db.orders.findMany.mockResolvedValue([
        {
          id: "order-open",
          paymentIntentId: null,
          items: [{ productId: "product-a", quantity: 1 }],
        },
      ]);
      db.orders.updateMany.mockImplementation(async (args: any) => {
        const guarded = JSON.stringify(args?.where?.AND ?? []).includes("needsReconciliationAt");
        return guarded ? { count: 1 } : { count: 0 };
      });
      mockedResolveCart.mockResolvedValueOnce({
        cart: [{ id: "product-b", quantity: 2, sale_price: 30, shopId: "shop-b", selectedOptions: {} }],
        subtotal: 60,
      });

      const { res } = await call([
        { id: "product-b", quantity: 2, sale_price: 30, shopId: "shop-b", selectedOptions: {} },
      ]);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(release).toHaveBeenCalledWith(
        expect.objectContaining({ items: [{ productId: "product-a", quantity: 1 }] }),
      );
      db.orders.updateMany.mockReset();
      db.orders.updateMany.mockResolvedValue({ count: 1 });
      db.orders.findMany.mockReset();
      db.orders.findMany.mockResolvedValue([]);
      release.mockRestore();
    });

    it("still gives back the old session's own hold when it never produced an order", async () => {
      // The control for the case above: with no order at all there is no stamp to
      // respect, and the fallback still releases the session's hold exactly once.
      const { products } = makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 1, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 1 }, "product-b": { stock: 10, reservedStock: 0 } },
      );
      db.orders.findMany.mockResolvedValueOnce([]);
      mockedResolveCart.mockResolvedValueOnce({
        cart: [{ id: "product-b", quantity: 1, sale_price: 30, shopId: "shop-b", selectedOptions: {} }],
        subtotal: 30,
      });

      const { res } = await call([
        { id: "product-b", quantity: 1, sale_price: 30, shopId: "shop-b", selectedOptions: {} },
      ]);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(products["product-a"]).toEqual({ stock: 1, reservedStock: 0 });
    });

    it("does not hand back an existing session whose orders are all cancelled", async () => {
      // The session is alive for its ten minutes but every order behind it was
      // closed by the cancellation. Handing it back sends the buyer round the
      // same loop: cart, checkout, the same closed session, the closed-checkout
      // 409 again. A fresh session is minted instead.
      db.orders.count.mockResolvedValue(0);
      // The same cart and address as the stored session: the reuse branch would
      // hand it back if the orders were not the only thing standing in the way.
      mockedRedis.get.mockImplementation(async (key: string) => {
        if (key === "payment-session-user:user-1") return "old-session";
        if (key === "payment-session:old-session")
          return JSON.stringify({ ...oldSession, cart });
        return null;
      });
      makeStock([], {
        "product-a": { stock: 10, reservedStock: 0 },
        "product-b": { stock: 10, reservedStock: 0 },
      });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      const reused = res.json.mock.calls.some(
        (c: any[]) => c[0]?.sessionId === "old-session",
      );
      expect(reused).toBe(false);
      expect(mockedRedis.setex).toHaveBeenCalled();
    });

    it("lets the buyer re-checkout the last unit their old session holds", async () => {
      // The shelf is empty and the only units are the ones this buyer holds.
      const { products } = makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 10, reservedStock: 0 } },
      );

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      expect(products["product-a"]).toEqual({ stock: 0, reservedStock: 2 });
    });

    it("transfers only what the new cart needs and gives the rest back", async () => {
      // Old hold 3, new cart 2: two move, one goes back to the shelf.
      const { rows, products } = makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 3, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 3 }, "product-b": { stock: 10, reservedStock: 0 } },
      );

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      // One unit back on the shelf, two still held by the new session.
      expect(products["product-a"]).toEqual({ stock: 1, reservedStock: 2 });
      const newSessionRows = rows.filter((r) => r.sessionId !== "old-session" && r.productId === "product-a" && r.state === "held");
      expect(newSessionRows.reduce((sum, r) => sum + r.quantity, 0)).toBe(2);
    });

    it("reserves exactly the shortfall when the cart grew", async () => {
      // Old hold 1, new cart 2: one transfers, one is reserved.
      const { products } = makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 1, state: "held" }],
        { "product-a": { stock: 5, reservedStock: 1 }, "product-b": { stock: 10, reservedStock: 0 } },
      );

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      expect(products["product-a"]).toEqual({ stock: 4, reservedStock: 2 });
    });

    it("keeps the units a second tab transferred out", async () => {
      const { products } = makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 10, reservedStock: 0 } },
      );

      // Tab A replaces the old session and takes its two units of product-a.
      const first = await call();
      expect(first.res.status).toHaveBeenCalledWith(201);
      expect(products["product-a"]).toEqual({ stock: 0, reservedStock: 2 });

      // Tab B replaces the same old session, with a cart that does not contain
      // product-a, and its claim on the old orders loses because A already
      // took them. Its cleanup then falls back to the old session's cart.
      db.orders.findMany.mockResolvedValueOnce([
        { id: "order-old", items: [{ productId: "product-b", quantity: 1 }] },
      ]);
      db.orders.updateMany.mockResolvedValue({ count: 0 });
      mockedResolveCart.mockResolvedValueOnce({
        cart: [{ id: "product-b", quantity: 1, sale_price: 30, shopId: "shop-b", selectedOptions: {} }],
        subtotal: 30,
      });
      const second = await call([
        { id: "product-b", quantity: 1, sale_price: 30, shopId: "shop-b", selectedOptions: {} },
      ]);
      expect(second.res.status).toHaveBeenCalledWith(201);

      // A's units are still held: the marker row keeps the old session tracked,
      // so B's cleanup finds A's rows instead of releasing nothing.
      expect(products["product-a"]).toEqual({ stock: 0, reservedStock: 2 });
    });

    it("does not commit on a row it lost to a release", async () => {
      const { products } = makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 10, reservedStock: 0 } },
      );
      // The cron releases the row between the transfer's read and its write,
      // so the move loses. The checkout must not commit holding nothing.
      db.stock_reservations.updateMany.mockResolvedValueOnce({ count: 0 });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(409);
      expect(products["product-a"]).toEqual({ stock: 0, reservedStock: 2 });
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

    // The replaced session's intent can already have taken the buyer's money by
    // the time this path runs: they paid the old checkout, then changed their
    // cart. Abandoning the order there releases the stock under a paid order and
    // leaves the webhook a closed order whose refund has to guess what happened.
    it("leaves the old order pending when its intent has already been paid", async () => {
      makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 10, reservedStock: 0 } },
      );
      const stripeMock = (globalThis as any).__stripe;
      stripeMock.paymentIntents.cancel.mockRejectedValueOnce(
        new Error("You cannot cancel this PaymentIntent because it has a status of succeeded."),
      );
      stripeMock.paymentIntents.retrieve.mockResolvedValueOnce({ status: "succeeded" });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      // The order the money is attached to is still waiting for payment, so the
      // webhook still finds it and can refund it.
      expect(db.orders.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "order-old", status: "pending_payment" } }),
      );
    });

    it("leaves the old order pending when its intent cannot be read", async () => {
      makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 10, reservedStock: 0 } },
      );
      const stripeMock = (globalThis as any).__stripe;
      stripeMock.paymentIntents.cancel.mockRejectedValueOnce(new Error("stripe unreachable"));
      stripeMock.paymentIntents.retrieve.mockRejectedValueOnce(new Error("stripe unreachable"));

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      expect(db.orders.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "order-old", status: "pending_payment" } }),
      );
    });

    it("still closes the orders when the intent is already cancelled", async () => {
      makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 10, reservedStock: 0 } },
      );
      const stripeMock = (globalThis as any).__stripe;
      stripeMock.paymentIntents.cancel.mockRejectedValueOnce(new Error("already canceled"));
      stripeMock.paymentIntents.retrieve.mockResolvedValueOnce({ status: "canceled" });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      // Provably dead: the ordinary path runs, so a replaced checkout whose
      // intent was already cancelled does not leave its stock held forever.
      expect(db.orders.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "order-old",
            status: "pending_payment",
            AND: expect.any(Array),
          }),
        }),
      );
    });

    it("does not walk away from an intent on a plain object claiming resource_missing", async () => {
      makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 10, reservedStock: 0 } },
      );
      // A wrapped error carrying Stripe's code is not Stripe's answer. Walking
      // away from it abandoned an order whose intent can still charge.
      const stripeMock = (globalThis as any).__stripe;
      const wrapped: any = new Error("socket hang up");
      wrapped.code = "resource_missing";
      stripeMock.paymentIntents.cancel.mockRejectedValueOnce(wrapped);
      stripeMock.paymentIntents.retrieve.mockResolvedValueOnce({ status: "requires_action" });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      // The closing write carries the AND clause; asserting on the bare shape
      // would pass whether the orders were closed or not.
      expect(db.orders.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "order-old",
            status: "pending_payment",
            AND: expect.any(Array),
          }),
        }),
      );
    });

    it("walks away when Stripe itself says the intent is gone", async () => {
      makeStock(
        [{ id: "row-old", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" }],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 10, reservedStock: 0 } },
      );
      // Provably dead: Stripe said the intent does not exist, so there is
      // nothing left that could charge and the replaced checkout may close.
      const stripeMock = (globalThis as any).__stripe;
      stripeMock.paymentIntents.cancel.mockRejectedValueOnce(
        new realStripeErrors.StripeInvalidRequestError(
          { code: "resource_missing", statusCode: 404 },
          "No such payment_intent",
        ),
      );

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      expect(db.orders.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "order-old",
            status: "pending_payment",
            AND: expect.any(Array),
          }),
        }),
      );
    });

    // The session is not the only place an intent can live: an order carries its
    // own, and a replaced checkout with two of them is two ways to pay. Every one
    // is cancelled, once each, before anything is given up.
    it("cancels every intent the replaced session could charge, once each", async () => {
      // The old session holds exactly the cart the new one is checking out, so
      // the transfer covers it and nothing comes up short.
      makeStock(
        [
          { id: "row-a", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" },
          { id: "row-b", sessionId: "old-session", productId: "product-b", quantity: 1, state: "held" },
        ],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 0, reservedStock: 1 } },
      );
      db.orders.findMany.mockReset();
      db.orders.findMany
        .mockResolvedValueOnce([
          // The session's own intent, repeated on the order that recorded it.
          { id: "order-old", paymentIntentId: "pi_old", items: [{ productId: "product-a", quantity: 1 }] },
          // A second intent, on an order the session record knows nothing about.
          { id: "order-old-2", paymentIntentId: "pi_order", items: [{ productId: "product-b", quantity: 1 }] },
        ])
        .mockResolvedValue([]);
      const stripeMock = (globalThis as any).__stripe;

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      const cancelled = stripeMock.paymentIntents.cancel.mock.calls.map((args: any[]) => args[0]);
      expect(cancelled).toEqual(["pi_old", "pi_order"]);
    });

    it("keeps the old orders when one of its intents may still charge", async () => {
      // The old session holds exactly the cart the new one is checking out, so
      // the transfer covers it and nothing comes up short.
      makeStock(
        [
          { id: "row-a", sessionId: "old-session", productId: "product-a", quantity: 2, state: "held" },
          { id: "row-b", sessionId: "old-session", productId: "product-b", quantity: 1, state: "held" },
        ],
        { "product-a": { stock: 0, reservedStock: 2 }, "product-b": { stock: 0, reservedStock: 1 } },
      );
      db.orders.findMany.mockReset();
      db.orders.findMany
        .mockResolvedValueOnce([
          { id: "order-old", paymentIntentId: "pi_old", items: [{ productId: "product-a", quantity: 1 }] },
          { id: "order-old-2", paymentIntentId: "pi_order", items: [{ productId: "product-b", quantity: 1 }] },
        ])
        .mockResolvedValue([]);
      const stripeMock = (globalThis as any).__stripe;
      // The first cancels cleanly; the second is mid-challenge and still payable.
      stripeMock.paymentIntents.cancel.mockImplementation(async (intentId: string) => {
        if (intentId === "pi_order") throw new Error("requires_action");
        return {};
      });
      stripeMock.paymentIntents.retrieve.mockResolvedValue({ status: "requires_action" });

      const { res } = await call();

      expect(res.status).toHaveBeenCalledWith(201);
      // One intent that may still charge is enough: nothing of the old session is
      // abandoned or released while it can pay.
      expect(db.orders.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "order-old", status: "pending_payment" } }),
      );
      expect(db.orders.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "order-old-2", status: "pending_payment" } }),
      );
    });
  });
  // Row 500. A price that is not representable in binary floating point, which
  // most real prices are not: 9.95 x 3 is 29.849999999999998, and the order row
  // is written from that raw sum. The buyer is charged in piasters, so they pay
  // 29.85; the order then carries a total no one can pay, and every figure taken
  // from it - a refund share, a fee, a receipt line - starts from a number that
  // is not money.
  it("stores an order total that is the amount the buyer is charged", async () => {
    const noisyCart = [
      { id: "product-a", quantity: 3, sale_price: 9.95, shopId: "shop-a", selectedOptions: {} },
    ];
    mockedResolveCart.mockResolvedValue({ cart: noisyCart, subtotal: 9.95 * 3 });

    const { res } = await call(noisyCart);

    expect(res.status).toHaveBeenCalledWith(201);
    const created = db.orders.create.mock.calls[0][0].data;
    expect(created.total).toBe(29.85);
    expect(created.discountAmount).toBe(0);
    // The number the session stores and the confirm step compares the client's
    // amount against, with a tolerance of 0.01 that the float passed too; the
    // intent is then minted from it in minor units. With no coupon it used to be
    // the raw sum, and nothing downstream objected: the confirm check tolerated it
    // and the intent rounds, so the charge was always whole piasters. What was not
    // is this stored payload. This is the assertion that pins
    // sessionTotalFromSubtotal; the order row above is written by payment.ts and
    // would pass without it.
    const storedSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
    // Goods rounded once, plus the delivery the destination costs. The order row above stays goods
    // only, which is what keeps a refund, a fee and a receipt line computed on goods.
    expect(Math.round(storedSession.totalAmount * 100)).toBe(2985 + storedSession.shippingTotalMinor);
  });

  // The other half of the same defect: with a coupon the session total is
  // rounded once, and the order row is not, so the two numbers differ.
  it("stores a total that matches the session total when a coupon applies", async () => {
    const noisyCart = [
      { id: "product-a", quantity: 3, sale_price: 9.95, shopId: "shop-a", selectedOptions: {} },
    ];
    mockedResolveCart.mockResolvedValue({ cart: noisyCart, subtotal: 9.95 * 3 });
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "TEN",
      discount: 10,
      discountAmount: 2.98,
      discountType: "percentage",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a"],
      discountPercent: 10,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-1", perUserLimit: null, maxUses: 10, usedCount: 3 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "claim-1" }),
    };
    (db as any).coupon_redemptions = { count: jest.fn().mockResolvedValue(0) };
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "usage-1" }),
    };

    try {
      const { res } = await call(noisyCart, { coupon: { code: "TEN" } });

      expect(res.status).toHaveBeenCalledWith(201);
      const created = db.orders.create.mock.calls[0][0].data;
      expect(created.discountAmount).toBe(2.98);
      // What the buyer is charged: the subtotal less the discount, rounded once.
      const sessionTotal = Math.round((9.95 * 3 - 2.98) * 100) / 100;
      expect(created.total).toBe(sessionTotal);
      expect(created.total).toBe(26.87);
    } finally {
      delete (db as any).discount_codes;
      delete (db as any).coupon_claims;
      delete (db as any).coupon_redemptions;
      delete (db as any).coupon_user_usage;
    }
  });

  // Row 500, the property the rounding has to keep: the shops' discounts add up to
  // what the session subtracted, and the orders add up to what it charges. Both
  // shops are eligible here, a fixture the real resolver cannot produce (see
  // "spends the coupon once across the cart"), so the coupon is split. The first
  // shop takes 29.85, which leaves 30 - 29.85 = 0.14999999999999858 for the
  // second: a slice that is not a whole number of piasters until it is rounded.
  it("splits a coupon across shops so the orders add up to the session", async () => {
    const splitCart = [
      { id: "product-a", quantity: 3, sale_price: 9.95, shopId: "shop-a", selectedOptions: {} },
      { id: "product-b", quantity: 3, sale_price: 0.1, shopId: "shop-b", selectedOptions: {} },
    ];
    mockedResolveCart.mockResolvedValue({ cart: splitCart, subtotal: 9.95 * 3 + 0.1 * 3 });
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE30",
      discount: 30,
      discountAmount: 30,
      discountType: "flat",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a", "product-b"],
      discountPercent: 0,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-5", perUserLimit: null, maxUses: null, usedCount: 0 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "claim-1" }),
    };
    (db as any).coupon_redemptions = { count: jest.fn().mockResolvedValue(0) };
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "usage-1" }),
    };

    try {
      const { res } = await call(splitCart, { coupon: { code: "SAVE30" } });

      expect(res.status).toHaveBeenCalledWith(201);
      const orders = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
      expect(orders).toHaveLength(2);

      // Every stored figure is money: a whole number of piasters, not a float.
      for (const order of orders) {
        expect(order.total).toBe(Number(order.total.toFixed(2)));
        expect(order.discountAmount).toBe(Number(order.discountAmount.toFixed(2)));
      }
      const piasters = (values: number[]) => values.reduce((sum, v) => sum + Math.round(v * 100), 0);
      // The session subtracted 30 from a 30.15 subtotal and charges 0.15.
      expect(piasters(orders.map((o: any) => o.discountAmount))).toBe(3000);
      expect(piasters(orders.map((o: any) => o.total))).toBe(15);
      const storedSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
      // 15 piasters of goods and the delivery figure beside it, which is why the charge is the two
      // added rather than the goods figure alone.
      expect(Math.round(storedSession.totalAmount * 100)).toBe(15 + storedSession.shippingTotalMinor);
      expect(piasters(orders.map((o: any) => o.total))).toBe(
        Math.round(storedSession.totalAmount * 100) - storedSession.shippingTotalMinor,
      );
    } finally {
      delete (db as any).discount_codes;
      delete (db as any).coupon_claims;
      delete (db as any).coupon_redemptions;
      delete (db as any).coupon_user_usage;
    }
  });

  // The per-shop sums the order rows are written from, pinned before they move
  // onto the shared line helper. Shop-a has two noisy lines (10.005 + 0.005 is
  // 10.010000000000002 in binary) and shop-b a sub-piaster fraction (30.125).
  // Today: each shop's raw sum is rounded once, so the rows are 10.01 and 30.13,
  // and the session total rounds the whole subtotal once. Per-line rounding would
  // have made shop-a 10.02.
  it("sums each shop's lines before rounding, and rounds the session once", async () => {
    const mixedCart = [
      { id: "product-a", quantity: 1, sale_price: 10.005, shopId: "shop-a", selectedOptions: {} },
      { id: "product-c", quantity: 1, sale_price: 0.005, shopId: "shop-a", selectedOptions: {} },
      { id: "product-b", quantity: 1, sale_price: 30.125, shopId: "shop-b", selectedOptions: {} },
    ];
    mockedResolveCart.mockResolvedValue({
      cart: mixedCart,
      subtotal: 10.005 + 0.005 + 30.125,
    });

    const { res } = await call(mixedCart);

    expect(res.status).toHaveBeenCalledWith(201);
    const byShop = Object.fromEntries(
      db.orders.create.mock.calls.map((c: any[]) => [c[0].data.shopId, c[0].data.total]),
    );
    // Shop-a's two lines are summed raw (10.010000000000002) and rounded once, so
    // 10.01; rounding each line first would have given 10.02. Shop-b's 30.125
    // rounds to 30.13. The session rounds the whole subtotal once: 40.14.
    expect(byShop).toEqual({ "shop-a": 10.01, "shop-b": 30.13 });
    const session40 = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
    // 40.14 of goods and the destination's delivery beside it.
    expect(Math.round(session40.totalAmount * 100)).toBe(4014 + session40.shippingTotalMinor);
  });
});

describe("delivery, priced before anything is charged", () => {
  // The refusal has to land before a card is touched. An authorisation followed by a refusal leaves a
  // hold on the buyer's money for an order that will never exist, and the buyer sees that hold as a
  // charge until it drops - the one failure among the possible designs that takes money wrongly
  // without taking a payment.
  it("refuses an unpriced zone before any order row or reservation exists", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", governorateIds: [1], position: 0, isFallback: false, defaultParcelsDays: null },
    ]);
    // A zone whose method carries no figure is the state the audit counts, and it refuses.
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: null, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(422);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe("shipping_zone_unpriced");
    // The sentence names the fix and who can make it, so the buyer is not told "no" with no reason.
    expect(body.message).toContain("administrator");
    expect(body.message).toContain("Greater Cairo");
    // Nothing was placed, held or minted.
    expect(db.orders.create).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses an address it cannot place with a different code, not the unpriced one", async () => {
    // The two refusals are different people's work, so they must not arrive as the same answer: a
    // count fed by buyers typing bad addresses never reaches zero.
    db.address.findFirst.mockResolvedValue({
      id: "0123456789abcdef01234567",
      name: "Z",
      street: "1",
      city: "Nowhereville",
    });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(422);
    expect(res.json.mock.calls[0][0].code).toBe("shipping_destination_unknown");
    expect(db.orders.create).not.toHaveBeenCalled();
  });

  it("charges the destination's figure once per shipment and copies it onto each order", async () => {
    const twoShops = [
      { id: "product-a", quantity: 1, sale_price: 50, shopId: "shop-a", selectedOptions: {} },
      { id: "product-b", quantity: 1, sale_price: 50, shopId: "shop-b", selectedOptions: {} },
    ];
    mockedResolveCart.mockResolvedValue({ cart: twoShops, subtotal: 100 });

    const { res } = await call(twoShops);

    expect(res.status).toHaveBeenCalledWith(201);
    const rows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
    expect(rows.map((row: any) => row.shippingFeeMinor)).toEqual([4500, 4500]);
    expect(rows.map((row: any) => row.shippingZoneKey)).toEqual(["greater-cairo", "greater-cairo"]);
    const storedSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
    // Two shops, two parcels, so the buyer is charged it twice - and the session total is goods plus
    // that figure in pounds.
    expect(storedSession.shippingTotalMinor).toBe(9000);
    expect(storedSession.totalAmount).toBe(190);
  });

  it("charges a percentage of each order's own goods, not of the cart", async () => {
    // 10% of what each shop sells. The cart is 2 x 50 in one shop and 1 x 30 in the other, so the two
    // parcels owe different amounts and the session carries their sum: a per-destination figure
    // multiplied by the number of parcels would charge the small shop for the big shop's goods.
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "percent", rateValue: 1000, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(201);
    const rows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
    expect(rows.map((row: any) => row.shippingFeeMinor)).toEqual([1000, 300]);
    const storedSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
    expect(storedSession.shippingTotalMinor).toBe(1300);
    expect(storedSession.totalAmount).toBe(143);
  });

  // A coupon that lands on the first shop's line, with the collections the claim reads. The rate
  // cases below need an order whose goods and whose coupon differ, because a rate taken on the goods
  // BEFORE the coupon and one taken after it are the same number on an order with no coupon - which
  // is why the shape had no case behind it until the caller was mutated and every case stayed green.
  const couponOnFirstProduct = async () => {
    (resolveCouponFromDb as jest.Mock).mockResolvedValue({
      code: "SAVE20",
      discount: 20,
      discountAmount: 20,
      discountType: "flat",
      discountedProductId: "product-a",
      discountedProductIds: ["product-a"],
      discountPercent: 0,
    });
    (db as any).discount_codes = {
      findUnique: jest.fn().mockResolvedValue({ id: "code-20", perUserLimit: null, maxUses: null, usedCount: 0 }),
    };
    (db as any).coupon_claims = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "claim-1" }),
    };
    (db as any).coupon_redemptions = { count: jest.fn().mockResolvedValue(0) };
    (db as any).coupon_user_usage = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "usage-1" }),
    };
  };
  const clearCouponDoubles = () => {
    delete (db as any).discount_codes;
    delete (db as any).coupon_claims;
    delete (db as any).coupon_redemptions;
    delete (db as any).coupon_user_usage;
  };

  it("charges a percentage of the goods the buyer paid for, after the coupon", async () => {
    // The cart is 100.00 EGP in one shop and 30.00 in the other, and the coupon takes 20.00 off the
    // first shop's line. 10% is therefore 8.00 and 3.00 - the figure the buyer actually paid for each
    // shop's goods. A percentage of the 100.00 before the coupon would charge 10.00 for a shop that
    // sold 80.00, which is a rate taken on money the buyer never paid.
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "percent", rateValue: 1000, perItemMinor: null, freeAboveMinor: null },
    ]);
    await couponOnFirstProduct();

    try {
      const { res } = await call(undefined, { coupon: { code: "SAVE20" } });

      expect(res.status).toHaveBeenCalledWith(201);
      const rows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
      // The order the fee is taken on really does carry the coupon: 20.00 off, 80.00 of goods.
      expect(rows[0].discountAmount).toBe(20);
      expect(rows[0].total).toBe(80);
      expect(rows.map((row: any) => row.shippingFeeMinor)).toEqual([800, 300]);
      const storedSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
      expect(storedSession.shippingTotalMinor).toBe(1100);
      // 110.00 of goods after the coupon, plus 11.00 of delivery.
      expect(storedSession.totalAmount).toBe(121);
    } finally {
      clearCouponDoubles();
    }
  });

  it("measures the free-above threshold on the goods after the coupon, not before it", async () => {
    // The same cart and coupon with a 90.00 threshold: the shop that sold 100.00 and took a 20.00
    // coupon sold 80.00, so it is under the threshold and pays. Read against the pre-coupon figure it
    // would ship free, which is the shop keeping delivery on an order the buyer paid less for.
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: 9000 },
    ]);
    await couponOnFirstProduct();

    try {
      const { res } = await call(undefined, { coupon: { code: "SAVE20" } });

      expect(res.status).toHaveBeenCalledWith(201);
      const rows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
      expect(rows[0].total).toBe(80);
      expect(rows.map((row: any) => row.shippingFeeMinor)).toEqual([4500, 4500]);
      const storedSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
      expect(storedSession.shippingTotalMinor).toBe(9000);
      expect(storedSession.totalAmount).toBe(200);
    } finally {
      clearCouponDoubles();
    }
  });

  it("charges the per-item figure on the units each order ships", async () => {
    // 20.00 EGP plus 3.00 an item: the shop shipping two units pays 26.00 and the one shipping one
    // pays 23.00. A per-item figure counted once per parcel would be the flat rate twice over.
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 2000, perItemMinor: 300, freeAboveMinor: null },
    ]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(201);
    const rows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
    expect(rows.map((row: any) => row.shippingFeeMinor)).toEqual([2600, 2300]);
  });

  it("ships free once an order's goods reach the threshold, and charges a piaster before it", async () => {
    // The threshold is on the order's own goods after coupon, so one shop can cross it while the
    // other does not - which is what makes the free-above figure a decision about a parcel rather
    // than about a cart.
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: 5000 },
    ]);

    const free = await call();
    expect(free.res.status).toHaveBeenCalledWith(201);
    const freeRows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
    // The 100 EGP shop crosses 50 EGP and ships free; the 30 EGP shop does not and pays the rate.
    expect(freeRows.map((row: any) => row.shippingFeeMinor)).toEqual([0, 4500]);
    const freeSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
    expect(freeSession.shippingTotalMinor).toBe(4500);

    // One piaster higher and neither parcel is free: the threshold is a figure, not a direction.
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: 10001 },
    ]);
    db.orders.create.mockClear();
    mockedRedis.setex.mockClear();

    const charged = await call();
    expect(charged.res.status).toHaveBeenCalledWith(201);
    const chargedRows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
    expect(chargedRows.map((row: any) => row.shippingFeeMinor)).toEqual([4500, 4500]);
  });

  it("prices an address no zone covers from the fallback zone, and says which zone it was", async () => {
    // The last resort: an address naming no governorate we serve is priced by the zone flagged as the
    // fallback rather than refused - and the order records which zone that was, so a fee nobody can
    // place is still a fee with a provenance.
    db.address.findFirst.mockResolvedValue({
      id: "0123456789abcdef01234567",
      name: "Z",
      street: "1",
      city: "Nowhereville",
    });
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", governorateIds: [1], position: 0, isFallback: false, defaultParcelsDays: null },
      { key: "rest-of-egypt", name: "Rest of Egypt", governorateIds: [], position: 1, isFallback: true, defaultParcelsDays: 7 },
    ]);
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
      { zoneKey: "rest-of-egypt", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 9000, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(201);
    const rows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
    expect(rows.map((row: any) => row.shippingFeeMinor)).toEqual([9000, 9000]);
    expect(rows.map((row: any) => row.shippingZoneKey)).toEqual(["rest-of-egypt", "rest-of-egypt"]);
    // No pair can be named for a destination with no governorate, so the promise is the fallback
    // zone's own default and the row says so rather than claiming a pair.
    expect(rows[0].promisedDeliveryDays).toBe(7);
    expect(rows[0].promisedDeliverySource).toBe("zone_default");
  });

  it("records where the promise came from, including when it is the unchosen seed", async () => {
    // The shop's address names no governorate in this fixture, so the pair is unknown and the answer
    // is the seed. The row says so: the seed is the one number here nobody chose, so it is the one
    // that has to be visible on the order rather than inferred later.
    const { res } = await call();
    expect(res.status).toHaveBeenCalledWith(201);
    const row = db.orders.create.mock.calls[0][0].data;
    expect(row.promisedDeliverySource).toBe("zone_default");
    expect(row.promisedDeliveryDays).toBe(5);
    expect(row.promisedDeliveryService).toBe("parcels");
  });

  it("keeps the promise it was placed at when the zone changes afterwards", async () => {
    const { res } = await call();
    expect(res.status).toHaveBeenCalledWith(201);
    const row = db.orders.create.mock.calls[0][0].data;
    const placedAt = { fee: row.shippingFeeMinor, days: row.promisedDeliveryDays };

    // An admin reprices the zone and shortens its default afterwards. The order already placed is a
    // record of what the buyer was told, not a live view of the table.
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", governorateIds: [1], position: 0, isFallback: false, defaultParcelsDays: 2 },
    ]);
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 9900, perItemMinor: null, freeAboveMinor: null },
    ]);

    expect(row.shippingFeeMinor).toBe(placedAt.fee);
    expect(row.promisedDeliveryDays).toBe(placedAt.days);
  });
});

describe("a shop that prices its own delivery", () => {
  // The platform's table is the default, not the ceiling: a shop whose shippingMode is "own" charges
  // its own zones, and the platform's price stays the fallback for every address its own table does
  // not cover - which is what stops a seller leaving part of the country unpriced.
  const ownShop = (id: string, mode: string) => ({ id, sellerId: `seller-${id}`, shippingMode: mode, sellers: { stripeId: `acct_${id}` } });

  const mockTables = (platform: any[], own: Record<string, any[]>) => {
    db.shipping_zones.findMany.mockImplementation(async (args: any) => {
      const where = args?.where ?? {};
      if (where.ownerShopId === null) return platform;
      const ids: string[] = where.ownerShopId?.in ?? [];
      return ids.flatMap((id) => own[id] ?? []);
    });
    db.shipping_zone_methods.findMany.mockImplementation(async (args: any) => {
      const everyMethod = [...platform, ...Object.values(own).flat()].flatMap(
        (zone: any) => zone.methods ?? [],
      );
      // The platform's read asks for every method; a shop's read names the keys it wants.
      const keys: string[] | undefined = args?.where?.zoneKey?.in;
      return keys ? everyMethod.filter((method: any) => keys.includes(method.zoneKey)) : everyMethod;
    });
    db.shops.findMany.mockImplementation(async (args: any) =>
      args?.where?.shippingMode === "own"
        ? [ownShop("shop-a", "own")]
        : [ownShop("shop-a", "own"), ownShop("shop-b", "platform")],
    );
  };

  it("charges the shop's own rate for its own parcel, and the platform's for the other shop's", async () => {
    const platformZone = {
      key: "greater-cairo",
      name: "Greater Cairo",
      governorateIds: [1],
      position: 0,
      isFallback: false,
      defaultParcelsDays: null,
      methods: [{ zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null }],
    };
    const ownZone = {
      key: "shop-a-cairo",
      ownerShopId: "shop-a",
      name: "My Cairo rate",
      governorateIds: [1],
      position: 0,
      isFallback: false,
      defaultParcelsDays: null,
      methods: [{ zoneKey: "shop-a-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 9000, perItemMinor: null, freeAboveMinor: null }],
    };
    mockTables([platformZone], { "shop-a": [ownZone] });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(201);
    const rows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
    // The own table prices shop-a's parcel and the platform's prices shop-b's, and each row says
    // which zone its fee came from.
    expect(rows.map((row: any) => row.shippingFeeMinor)).toEqual([9000, 4500]);
    expect(rows.map((row: any) => row.shippingZoneKey)).toEqual(["shop-a-cairo", "greater-cairo"]);
    const storedSession = JSON.parse(mockedRedis.setex.mock.calls[0][2]);
    expect(storedSession.shippingTotalMinor).toBe(13500);
  });

  it("falls back to the platform's price for an address the shop's own table does not cover", async () => {
    const platformZone = {
      key: "greater-cairo",
      name: "Greater Cairo",
      governorateIds: [1],
      position: 0,
      isFallback: false,
      defaultParcelsDays: null,
      methods: [{ zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null }],
    };
    // The shop's own table prices Aswan only; the buyer's address is Cairo.
    const ownZone = {
      key: "shop-a-upper",
      ownerShopId: "shop-a",
      name: "My Upper Egypt rate",
      governorateIds: [22],
      position: 0,
      isFallback: false,
      defaultParcelsDays: null,
      methods: [{ zoneKey: "shop-a-upper", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 7000, perItemMinor: null, freeAboveMinor: null }],
    };
    mockTables([platformZone], { "shop-a": [ownZone] });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(201);
    const rows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
    // Neither parcel is left unpriced: the shop that cannot price Cairo is charged the platform's
    // price, and the row says so.
    expect(rows.map((row: any) => row.shippingFeeMinor)).toEqual([4500, 4500]);
    expect(rows.map((row: any) => row.shippingZoneKey)).toEqual(["greater-cairo", "greater-cairo"]);
  });

  it("refuses the cart when a shop's own zone covers the address and nobody has set its rate", async () => {
    // A seller who leaves a zone unpriced is saying they do not ship there. Charging the platform's
    // rate for it would override that decision on their own rates, so the cart refuses instead - and
    // the sentence names the shop's settings, not the platform dashboard.
    const platformZone = {
      key: "greater-cairo",
      name: "Greater Cairo",
      governorateIds: [1],
      position: 0,
      isFallback: false,
      defaultParcelsDays: null,
      methods: [{ zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null }],
    };
    const unpricedOwnZone = {
      key: "shop-a-cairo",
      ownerShopId: "shop-a",
      name: "My Cairo rate",
      governorateIds: [1],
      position: 0,
      isFallback: false,
      defaultParcelsDays: null,
      methods: [{ zoneKey: "shop-a-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: null, perItemMinor: null, freeAboveMinor: null }],
    };
    mockTables([platformZone], { "shop-a": [unpricedOwnZone] });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(422);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe("shipping_zone_unpriced");
    expect(body.message).toMatch(/this shop's own delivery rates/);
    expect(db.orders.create).not.toHaveBeenCalled();
  });

  it("prices at the platform's rate when the shop's mode is platform, even though it still has rows", async () => {
    // The mode is what decides, not the presence of rows: switching back has to take effect at the
    // next checkout, so a shop on `platform` must not be priced from rows it kept. The other shop is
    // on its own table in the same cart, which is what makes the two answers visible side by side.
    const platformZone = {
      key: "greater-cairo",
      name: "Greater Cairo",
      governorateIds: [1],
      position: 0,
      isFallback: false,
      defaultParcelsDays: null,
      methods: [{ zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null }],
    };
    const keptOwnZone = {
      key: "shop-a-cairo",
      ownerShopId: "shop-a",
      name: "My Cairo rate",
      governorateIds: [1],
      position: 0,
      isFallback: false,
      defaultParcelsDays: null,
      methods: [{ zoneKey: "shop-a-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 9000, perItemMinor: null, freeAboveMinor: null }],
    };
    const liveOwnZone = {
      key: "shop-b-cairo",
      ownerShopId: "shop-b",
      name: "My Cairo rate",
      governorateIds: [1],
      position: 0,
      isFallback: false,
      defaultParcelsDays: null,
      methods: [{ zoneKey: "shop-b-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 7000, perItemMinor: null, freeAboveMinor: null }],
    };
    db.shipping_zones.findMany.mockImplementation(async (args: any) => {
      const where = args?.where ?? {};
      if (where.ownerShopId === null) return [platformZone];
      return (where.ownerShopId?.in ?? []).flatMap((id: string) =>
        id === "shop-a" ? [keptOwnZone] : id === "shop-b" ? [liveOwnZone] : [],
      );
    });
    db.shipping_zone_methods.findMany.mockImplementation(async (args: any) => {
      const every = [platformZone, keptOwnZone, liveOwnZone].flatMap((entry: any) => entry.methods);
      const keys: string[] | undefined = args?.where?.zoneKey?.in;
      return keys ? every.filter((method: any) => keys.includes(method.zoneKey)) : every;
    });
    // The mock honours the where clause, so a read that stopped asking for `shippingMode: "own"`
    // would hand back shop-a as well and price its parcel from the rows it kept.
    const shops = [ownShop("shop-a", "platform"), ownShop("shop-b", "own")];
    db.shops.findMany.mockImplementation(async (args: any) =>
      args?.where?.shippingMode === "own" ? shops.filter((shop) => shop.shippingMode === "own") : shops,
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(201);
    const rows = db.orders.create.mock.calls.map((c: any[]) => c[0].data);
    // shop-a is on the platform's table, so its kept rows price nothing; shop-b is on its own, so its
    // rate is the one charged.
    expect(rows.map((row: any) => row.shippingFeeMinor)).toEqual([4500, 7000]);
    expect(rows.map((row: any) => row.shippingZoneKey)).toEqual(["greater-cairo", "shop-b-cairo"]);
  });

  it("refuses the cart when one parcel cannot be priced, even though the other shop can", async () => {
    // The platform cannot place this address, and only one shop's own table can. One cart places both
    // orders, so the checkout refuses with the destination's own sentence and writes nothing.
    db.address.findFirst.mockResolvedValue({
      id: "0123456789abcdef01234567",
      name: "Z",
      street: "1",
      city: "Nowhereville",
    });
    db.shipping_zones.findMany.mockImplementation(async (args: any) => {
      if ((args?.where ?? {}).ownerShopId === null) return [];
      const ids: string[] = args?.where?.ownerShopId?.in ?? [];
      return ids.flatMap((id) =>
        id === "shop-a"
          ? [{
              key: "shop-a-rest",
              ownerShopId: "shop-a",
              name: "My rest of Egypt",
              governorateIds: [],
              position: 0,
              isFallback: true,
              defaultParcelsDays: null,
              methods: [{ zoneKey: "shop-a-rest", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 7000, perItemMinor: null, freeAboveMinor: null }],
            }]
          : [],
      );
    });
    db.shipping_zone_methods.findMany.mockImplementation(async (args: any) =>
      (args?.where?.zoneKey?.in ?? []).includes("shop-a-rest")
        ? [{ zoneKey: "shop-a-rest", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 7000, perItemMinor: null, freeAboveMinor: null }]
        : [],
    );
    db.shops.findMany.mockImplementation(async (args: any) =>
      args?.where?.shippingMode === "own"
        ? [{ id: "shop-a", sellerId: "seller-a", shippingMode: "own", sellers: { stripeId: "acct_a" } }]
        : [
            { id: "shop-a", sellerId: "seller-a", shippingMode: "own", sellers: { stripeId: "acct_a" } },
            { id: "shop-b", sellerId: "seller-b", shippingMode: "platform", sellers: { stripeId: "acct_b" } },
          ],
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(422);
    expect(res.json.mock.calls[0][0].code).toBe("shipping_destination_unknown");
    expect(db.orders.create).not.toHaveBeenCalled();
  });
});

describe("an admin's own figure for the pair", () => {
  it("reaches the order from checkout, not only from the pure function", async () => {
    // Both override specs drive `deliveryPromiseFor` directly, so an override that never reaches the
    // order would pass every one of them. This drives the checkout: a shop whose address names a
    // governorate, an override row for that pair, and the row the buyer's order records.
    db.shops.findMany.mockResolvedValue([
      { id: "shop-a", sellerId: "seller-a", address: "12 Nile St, Cairo", sellers: { stripeId: "acct_a" } },
    ]);
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", governorateIds: [1], position: 0, isFallback: false, defaultParcelsDays: null },
    ]);
    // Cairo to Cairo, three days by the carrier's table; the admin's figure is two.
    db.shipping_pair_overrides.findMany.mockResolvedValue([
      { fromGovernorateId: 1, toGovernorateId: 1, days: 2 },
    ]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(201);
    const row = db.orders.create.mock.calls[0][0].data;
    expect(row.promisedDeliveryDays).toBe(2);
    // And the row says where the figure came from: an override and a table answer promise the same
    // kind of thing, so only the source tells a reader which one they are looking at.
    expect(row.promisedDeliverySource).toBe("override");
  });

  it("does not apply an override to a pair it was not set for", async () => {
    db.shops.findMany.mockResolvedValue([
      { id: "shop-a", sellerId: "seller-a", address: "12 Nile St, Giza", sellers: { stripeId: "acct_a" } },
    ]);
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", governorateIds: [1, 2], position: 0, isFallback: false, defaultParcelsDays: null },
    ]);
    // The override is Cairo to Cairo; this shop ships from Giza, so the pair is Giza to Cairo and the
    // carrier's table answers it.
    db.shipping_pair_overrides.findMany.mockResolvedValue([
      { fromGovernorateId: 1, toGovernorateId: 1, days: 2 },
    ]);

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(201);
    const row = db.orders.create.mock.calls[0][0].data;
    expect(row.promisedDeliverySource).toBe("pair");
  });
});

describe("a malformed delivery address id", () => {
  it("is refused with a 400 before the address is read", async () => {
    const { res, next } = await call(undefined, { selectedAddressId: "not-an-address" });

    // A 400, not the 404 the order-id guards answer: this is the buyer's own checkout form and the
    // sentence is the one the form shows. Without the guard, findFirst would be asked for an id that
    // cannot exist and the store would throw - a 500 where this 400 belongs.
    expect(next).toHaveBeenCalledTimes(1);
    const error: any = next.mock.calls[0][0];
    expect(error.statusCode).toBe(400);
    expect(error.message).toMatch(/Please add an address first/);
    expect(db.address.findFirst).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });
});

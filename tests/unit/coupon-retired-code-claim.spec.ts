// A seller can retire a code while an order that already holds it is still waiting for
// payment. The row stays - it is soft-deleted precisely because rows point at it - but its
// text is renamed to `deleted:<id>`, so the text the order carries answers to nothing. The
// claim the checkout wrote is then the only thing that links the order to the code, and these
// pin that the completion resolves the use through it rather than through the old text.
import { transactionView } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock(
  "stripe",
  () => {
    return class StripeMock {
      webhooks = { constructEvent: jest.fn() };
    };
  },
  { virtual: true },
);

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    // The order's version move is a raw command, like the coupon counter's own writes.
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "order-1": 1, "order-2": 1 }),
    order_events: {
      findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    orders: {
      updateMany: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(async () => ({ stateVersion: 1 })),
    },
    products: { updateMany: jest.fn(), findMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn() },
    discount_codes: { findUnique: jest.fn(), updateMany: jest.fn() },
    coupon_redemptions: {
      count: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    coupon_claims: { count: jest.fn(), deleteMany: jest.fn(), findMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    productAnalytics: { upsert: jest.fn().mockResolvedValue({}) },
    userAnalytics: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(), update: jest.fn() },
    shops: { findMany: jest.fn().mockResolvedValue([]) },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn().mockResolvedValue(null) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});

import prisma from "@packages/libs/prisma";
import { completeOrders } from "../../apps/order-service/src/controllers/order/shared";

const db = prisma as any;
const buyer = { id: "buyer-1", name: "Buyer", email: "b@example.com" };

const order = (over: Record<string, unknown> = {}) => ({
  id: "order-1",
  shopId: "shop-1",
  sessionId: "session-a",
  userId: "buyer-1",
  status: "pending_payment",
  total: 90,
  discountAmount: 10,
  couponCode: "SAVE10",
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  items: [{ productId: "p1", quantity: 1, price: 100, selectedOptions: {} }],
  ...over,
});

const complete = (candidate: any) =>
  completeOrders([candidate], buyer, { status: "Paid", paymentIntentId: "pi_1" }, "Credit Card");

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.$transaction.mockImplementation((work: any) => work(transactionView(db)));
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_redemptions.count.mockResolvedValue(0);
  db.coupon_redemptions.create.mockResolvedValue({});
  db.coupon_redemptions.findFirst.mockResolvedValue(null);
  db.coupon_claims.count.mockResolvedValue(0);
  db.coupon_claims.deleteMany.mockResolvedValue({ count: 1 });
  db.coupon_claims.findMany.mockResolvedValue([]);
  db.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  db.shops.findMany.mockResolvedValue([{ id: "shop-1", sellerId: "seller-1" }]);
});

it("takes the use on the code the claim names when the stored text was retired", async () => {
  const state = { usedCount: 0, maxUses: 10, perUserLimit: null, deactivatedAt: new Date() };
  db.discount_codes.findUnique.mockImplementation(async (args: any) => {
    // The rename: the text the order carries answers to nothing.
    if (args?.where?.discountCode) return null;
    if (args?.where?.id) return { ...state };
    return null;
  });
  db.discount_codes.updateMany.mockImplementation(async () => {
    state.usedCount += 1;
    return { count: 1 };
  });
  db.coupon_claims.findMany.mockResolvedValue([
    { sessionId: "session-a", couponId: "coupon-retired" },
  ]);

  const completed = await complete(order());

  expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
  // The claim is read by the order's session, not by the text that was renamed.
  expect(db.coupon_claims.findMany).toHaveBeenCalledWith({
    where: { sessionId: { in: ["session-a"] } },
    select: { sessionId: true, couponId: true },
  });
  expect(db.coupon_redemptions.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ couponId: "coupon-retired", orderId: "order-1" }),
  });
  expect(state.usedCount).toBe(1);
  // The claim becomes the redemption, as it does on the ordinary path.
  expect(db.coupon_claims.deleteMany).toHaveBeenCalledWith({ where: { sessionId: "session-a" } });
});

it("takes no use when the text resolves and no claim survives, which is today's behaviour", async () => {
  db.discount_codes.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.discountCode) return null;
    return null;
  });
  db.coupon_claims.findMany.mockResolvedValue([]);

  await complete(order());

  expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
  expect(db.discount_codes.updateMany).not.toHaveBeenCalled();
});

it("resolves a live code by its text and never reads the claim", async () => {
  const state = { usedCount: 0, maxUses: 10, perUserLimit: null, deactivatedAt: null };
  db.discount_codes.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.discountCode) return { id: "coupon-live" };
    if (args?.where?.id) return { ...state };
    return null;
  });
  db.discount_codes.updateMany.mockImplementation(async () => {
    state.usedCount += 1;
    return { count: 1 };
  });

  await complete(order());

  expect(db.coupon_claims.findMany).not.toHaveBeenCalled();
  expect(db.coupon_redemptions.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ couponId: "coupon-live" }),
  });
  expect(state.usedCount).toBe(1);
});

it("takes the use on a retired code at its cap instead of refunding a paid order", async () => {
  // A retired row's cap gates nothing: no further order can resolve its text, so refusing
  // here would refund a buyer whose money is already taken over a ceiling nobody can reach
  // again. The use is still counted, because usedCount is what the reconcile compares against
  // redemption rows.
  const state = { usedCount: 10, maxUses: 10, perUserLimit: null, deactivatedAt: new Date() };
  db.discount_codes.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.discountCode) return null;
    if (args?.where?.id) return { ...state };
    return null;
  });
  db.discount_codes.updateMany.mockImplementation(async () => {
    state.usedCount += 1;
    return { count: 1 };
  });
  db.coupon_claims.findMany.mockResolvedValue([
    { sessionId: "session-a", couponId: "coupon-retired" },
  ]);

  const completed = await complete(order());

  expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
  expect(db.coupon_redemptions.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ couponId: "coupon-retired" }),
  });
  expect(state.usedCount).toBe(11);
});

it("gives each order in one batch its own claim's code when two carry the same retired text", async () => {
  // A delete, a recreate and a second delete: two generations retired under the same text.
  // A code-keyed map would let the second order's claim decide for both and charge the first
  // order's use to a coupon it never spent.
  const states: Record<
    string,
    { usedCount: number; maxUses: number | null; perUserLimit: null; deactivatedAt: Date | null }
  > = {
    "coupon-gen1": { usedCount: 0, maxUses: null, perUserLimit: null, deactivatedAt: new Date() },
    "coupon-gen2": { usedCount: 0, maxUses: null, perUserLimit: null, deactivatedAt: new Date() },
  };
  db.discount_codes.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.discountCode) return null;
    const state = states[String(args?.where?.id)];
    return state ? { ...state } : null;
  });
  db.discount_codes.updateMany.mockImplementation(async (args: any) => {
    const state = states[String(args?.where?.id)];
    if (state) state.usedCount += 1;
    return { count: 1 };
  });
  db.coupon_claims.findMany.mockResolvedValue([
    { sessionId: "session-a", couponId: "coupon-gen1" },
    { sessionId: "session-b", couponId: "coupon-gen2" },
  ]);

  await completeOrders(
    [order({ id: "order-1", sessionId: "session-a" }), order({ id: "order-2", sessionId: "session-b" })],
    buyer,
    { status: "Paid", paymentIntentId: "pi_1" },
    "Credit Card",
  );

  const written = db.coupon_redemptions.create.mock.calls.map((call: any) => call[0].data);
  expect(written).toEqual([
    expect.objectContaining({ couponId: "coupon-gen1", orderId: "order-1" }),
    expect.objectContaining({ couponId: "coupon-gen2", orderId: "order-2" }),
  ]);
  expect(states["coupon-gen1"].usedCount).toBe(1);
  expect(states["coupon-gen2"].usedCount).toBe(1);
});

it("still refuses a live code at its cap when a claim named that row", async () => {
  // The exemption belongs to the row being retired, not to how the order found it. A live row
  // has a text that resolves, so this shape needs the text to miss for another reason - which
  // is exactly why the condition is read off the row rather than off the resolution path.
  const state = { usedCount: 10, maxUses: 10, perUserLimit: null, deactivatedAt: null };
  db.discount_codes.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.discountCode) return null;
    if (args?.where?.id) return { ...state };
    return null;
  });
  db.coupon_claims.findMany.mockResolvedValue([
    { sessionId: "session-a", couponId: "coupon-live" },
  ]);

  await expect(complete(order())).rejects.toMatchObject({ reason: "cap" });
  expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
  expect(state.usedCount).toBe(10);
});

describe("the per-user half of the exemption", () => {
  // Both sides in one place: the retired row must complete and count, the live row must refuse.
  // Without these, the `!rowRetired` on the per-user gate is unpinned - every other fixture
  // carries perUserLimit: null and never reaches the branch.
  const perUserFixture = (deactivatedAt: Date | null) => {
    const state = { usedCount: 0, maxUses: null, perUserLimit: 1, deactivatedAt };
    db.discount_codes.findUnique.mockImplementation(async (args: any) => {
      if (args?.where?.discountCode) return null;
      if (args?.where?.id) return { ...state };
      return null;
    });
    db.discount_codes.updateMany.mockImplementation(async () => {
      state.usedCount += 1;
      return { count: 1 };
    });
    db.coupon_claims.findMany.mockResolvedValue([
      { sessionId: "session-a", couponId: "coupon-row" },
    ]);
    // The buyer already holds this code's one use: one redemption, no live claim of their own.
    db.coupon_redemptions.count.mockResolvedValue(1);
    db.coupon_claims.count.mockResolvedValue(0);
    return state;
  };

  it("counts the use on a retired row the buyer is already over the per-user limit for", async () => {
    const state = perUserFixture(new Date());

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(db.coupon_redemptions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ couponId: "coupon-row" }),
    });
    expect(state.usedCount).toBe(1);
  });

  it("refuses the same row while it is live", async () => {
    const state = perUserFixture(null);

    await expect(complete(order())).rejects.toMatchObject({ reason: "per-user" });
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    expect(db.coupon_claims.deleteMany).not.toHaveBeenCalled();
    expect(state.usedCount).toBe(1);
    // The increment is taken before the per-user check refuses, so the fixture shows it. The
    // real transaction rolls it back - the refusal throws inside `$transaction`, and the code's
    // own comment says the increment above is undone by the rollback rather than by a second
    // write. This mock has no transaction, so what the counter holds here is the increment, not
    // its final value: asserted so the ordering is pinned, with the rollback named as the part
    // the fixture cannot show.
  });
});

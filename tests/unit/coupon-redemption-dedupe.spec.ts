// Row 698: coupon_redemptions has no unique key, so one use can become two rows, and
// every reader that counts rows then counts two uses. This change writes the identity of
// the use onto the row and makes the two writes refuse a row that already records it.
//
// The index that turns the refusal into a guarantee is a later step: it cannot be built
// while duplicate rows exist, and those are never deleted or merged to make a build. So
// nothing here may depend on duplicates being gone, and these cases assert the refusal as
// the reads produce it.
import { transactionView, asTransactionClient } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
  };
}, { virtual: true });

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    // The order's version move is a raw command, like the coupon counter's own writes.
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "order-1": 1, "order-2": 1 }),
    order_events: { findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { updateMany: jest.fn(), findMany: jest.fn() , findUnique: jest.fn(async () => ({ stateVersion: 1 })) },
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
    coupon_claims: { count: jest.fn(), deleteMany: jest.fn() },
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
import {
  redemptionAlreadyRecorded,
  redemptionDedupeKey,
} from "../../apps/order-service/src/utils/coupon-redemption";

const db = prisma as any;
const buyer = { id: "buyer-1", name: "Buyer", email: "b@example.com" };

const order = (over: Record<string, unknown> = {}) => ({
  id: "order-1",
  shopId: "shop-1",
  sessionId: "session-1",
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

const couponRow = (state: { usedCount: number; maxUses: number | null; perUserLimit: number | null }) => {
  db.discount_codes.findUnique.mockImplementation(async ({ select }: any) =>
    select && select.usedCount !== undefined ? { ...state } : { id: "code-1" },
  );
  db.discount_codes.updateMany.mockImplementation(async () => {
    state.usedCount += 1;
    return { count: 1 };
  });
};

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
  db.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  db.shops.findMany.mockResolvedValue([{ id: "shop-1", sellerId: "seller-1" }]);
});

describe("the identity of a coupon redemption", () => {
  it("is derived, so two writers that mean the same use compute the same string", () => {
    const one = { couponId: "code-1", userId: "buyer-1", orderId: "order-1" };
    expect(redemptionDedupeKey(one)).toBe("o:order-1|u:buyer-1|c:code-1");
    // Same use, same key - the property the column rests on.
    expect(redemptionDedupeKey({ ...one })).toBe(redemptionDedupeKey(one));
    // A different order, buyer or coupon is a different use.
    expect(redemptionDedupeKey({ ...one, orderId: "order-2" })).not.toBe(redemptionDedupeKey(one));
    expect(redemptionDedupeKey({ ...one, userId: "buyer-2" })).not.toBe(redemptionDedupeKey(one));
    expect(redemptionDedupeKey({ ...one, couponId: "code-2" })).not.toBe(redemptionDedupeKey(one));
  });

  it("lets the claim stand in for an order the redemption does not have", () => {
    const base = { couponId: "code-1", userId: "buyer-1", orderId: null };
    expect(redemptionDedupeKey({ ...base, sessionId: "session-1" })).toBe("s:session-1|u:buyer-1|c:code-1");
    // Two checkouts are two uses, so their keys must not collapse into one.
    expect(redemptionDedupeKey({ ...base, sessionId: "session-1" })).not.toBe(
      redemptionDedupeKey({ ...base, sessionId: "session-2" }),
    );
  });

  it("looks for the key and, for a row written before the column, for the triple behind it", async () => {
    const tx = { coupon_redemptions: { findFirst: jest.fn().mockResolvedValue({ id: "row-1" }) } };

    await expect(
      redemptionAlreadyRecorded({
        tx: asTransactionClient(tx),
        couponId: "code-1",
        userId: "buyer-1",
        dedupeKey: "o:order-1|u:buyer-1|c:code-1",
        orderId: "order-1",
      }),
    ).resolves.toBe(true);
    expect(tx.coupon_redemptions.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { dedupeKey: "o:order-1|u:buyer-1|c:code-1" },
          { orderId: "order-1", userId: "buyer-1", couponId: "code-1" },
        ],
      },
      select: { id: true },
    });

    // No order to match on: the key is the whole question.
    tx.coupon_redemptions.findFirst.mockResolvedValue(null);
    await expect(
      redemptionAlreadyRecorded({
        tx: asTransactionClient(tx),
        couponId: "code-1",
        userId: "buyer-1",
        dedupeKey: "s:session-1|u:buyer-1|c:code-1",
        orderId: null,
      }),
    ).resolves.toBe(false);
    expect(tx.coupon_redemptions.findFirst).toHaveBeenLastCalledWith({
      where: { dedupeKey: "s:session-1|u:buyer-1|c:code-1" },
      select: { id: true },
    });
  });
});

describe("a completion whose use is already on record", () => {
  it("takes neither the counter nor the allowance, and still succeeds", async () => {
    const state = { usedCount: 3, maxUses: 100, perUserLimit: 1 };
    couponRow(state);
    // The row an earlier completion of this order wrote.
    db.coupon_redemptions.findFirst.mockResolvedValue({ id: "redemption-1" });

    // It resolves with the completed order rather than throwing: the buyer keeps the
    // discount they already paid for.
    await expect(complete(order())).resolves.toHaveLength(1);

    // The counter did not move: the use it counts is the one already recorded.
    expect(state.usedCount).toBe(3);
    expect(db.discount_codes.updateMany).not.toHaveBeenCalled();
    // No second row for the same use.
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    // The allowance is not taken again either: coupon_user_usage is only written by the
    // retake, which is behind a successful create.
    expect(db.coupon_user_usage.updateMany).not.toHaveBeenCalled();
    // The session's claim is still consumed, so the sweep cannot hand the use back and
    // leave the buyer with a use they already spent.
    expect(db.coupon_claims.deleteMany).toHaveBeenCalledWith({ where: { sessionId: "session-1" } });
  });

  it("asks the question with the key this order and code derive", async () => {
    couponRow({ usedCount: 0, maxUses: 100, perUserLimit: null });
    db.coupon_redemptions.findFirst.mockResolvedValue({ id: "redemption-1" });

    await complete(order());

    expect(db.coupon_redemptions.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { dedupeKey: "o:order-1|u:buyer-1|c:code-1" },
          { orderId: "order-1", userId: "buyer-1", couponId: "code-1" },
        ],
      },
      select: { id: true },
    });
  });
});

describe("a completion that is the first for its use", () => {
  it("writes the key on the row it creates, and counts the use once", async () => {
    const state = { usedCount: 3, maxUses: 100, perUserLimit: null };
    couponRow(state);

    await expect(complete(order())).resolves.toHaveLength(1);

    expect(state.usedCount).toBe(4);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
    expect(db.coupon_redemptions.create).toHaveBeenCalledWith({
      data: {
        couponId: "code-1",
        userId: "buyer-1",
        orderId: "order-1",
        dedupeKey: "o:order-1|u:buyer-1|c:code-1",
      },
    });
  });
});

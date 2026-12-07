// A coupon use that cannot be counted must not become a discount nobody paid
// for. These drive the real completeOrders with a mocked prisma, so what is
// pinned is the claim it writes and the refusal it raises, not a mock's
// agreement.
jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
  };
}, { virtual: true });

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    orders: { updateMany: jest.fn(), findMany: jest.fn() },
    products: { updateMany: jest.fn(), findMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn() },
    discount_codes: { findUnique: jest.fn(), updateMany: jest.fn() },
    coupon_redemptions: { count: jest.fn(), create: jest.fn() },
    coupon_claims: { deleteMany: jest.fn() },
    productAnalytics: { upsert: jest.fn().mockResolvedValue({}) },
    userAnalytics: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(), update: jest.fn() },
    shops: { findMany: jest.fn().mockResolvedValue([]) },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn().mockResolvedValue(null) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { completeOrders, CouponCapReachedError } from "../../apps/order-service/src/controllers/order/shared";

const db = prisma as any;
const buyer = { id: "buyer-1", name: "Buyer", email: "b@example.com" };

const order = (over: Record<string, unknown> = {}) => ({
  id: "order-1",
  shopId: "shop-1",
  sessionId: null,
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

// The coupon's row, as the two reads in the claim see it.
const couponRow = (state: { usedCount: number; maxUses: number | null; perUserLimit: number | null }) => {
  db.discount_codes.findUnique.mockImplementation(async ({ select }: any) =>
    select && select.usedCount !== undefined ? { ...state } : { id: "d1" },
  );
  db.discount_codes.updateMany.mockImplementation(async () => {
    state.usedCount += 1;
    return { count: 1 };
  });
};

const complete = (candidate: any) =>
  completeOrders([candidate], buyer, { status: "Paid", paymentIntentId: "pi_1" }, "Credit Card");

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation((work: any) => work(db));
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_redemptions.count.mockResolvedValue(0);
  db.coupon_redemptions.create.mockResolvedValue({});
  db.coupon_claims.deleteMany.mockResolvedValue({ count: 1 });
  db.shops.findMany.mockResolvedValue([{ id: "shop-1", sellerId: "seller-1" }]);
});

describe("a code at its usage cap when the money arrives", () => {
  it("refuses the completion instead of taking the discount uncounted", async () => {
    const state = { usedCount: 5, maxUses: 5, perUserLimit: null };
    couponRow(state);

    await expect(complete(order())).rejects.toBeInstanceOf(CouponCapReachedError);

    // The whole point: nothing is counted, nothing is redeemed, and the use is
    // not taken - the discount is not given either.
    expect(db.discount_codes.updateMany).not.toHaveBeenCalled();
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    expect(db.coupon_claims.deleteMany).not.toHaveBeenCalled();
    expect(state.usedCount).toBe(5);
  });

  it("refuses the second of two checkouts that passed together, and counts the first", async () => {
    // Two sessions both passed the checkout check when the count was 0 and the
    // cap was 1. Whichever pays first takes the use; the other must not keep a
    // discount the platform never counted.
    const state = { usedCount: 0, maxUses: 1, perUserLimit: null };
    couponRow(state);
    const first = order({ id: "order-a", sessionId: "session-a" });
    const second = order({ id: "order-b", sessionId: "session-b" });

    const completed = await complete(first);
    expect(completed.map((o: any) => o.id)).toEqual(["order-a"]);
    expect(state.usedCount).toBe(1);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);

    await expect(complete(second)).rejects.toBeInstanceOf(CouponCapReachedError);
    expect(state.usedCount).toBe(1);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
  });
});

describe("a per-user limit reached between checkout and payment", () => {
  it("refuses the completion, and the increment it made is the transaction's to undo", async () => {
    const state = { usedCount: 0, maxUses: null, perUserLimit: 1 };
    couponRow(state);
    // The buyer's own redemption landed from the checkout that won.
    db.coupon_redemptions.count.mockResolvedValue(1);

    const failure = await complete(order()).catch((error: any) => error);

    expect(failure).toBeInstanceOf(CouponCapReachedError);
    expect(failure.reason).toBe("per-user");
    // One increment, no compensating write: the rollback is what puts it back,
    // so there is no window where the count is wrong for another checkout.
    expect(db.discount_codes.updateMany).toHaveBeenCalledTimes(1);
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
  });
});

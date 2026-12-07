// A coupon frozen into the payment session must still be a live code at the
// moment the order is placed. A code deleted, expired or used up mid-checkout
// makes the session total stale instead of quietly discounting the order.
const findManyProducts = jest.fn();
const findUniqueCode = jest.fn();
const findManyShops = jest.fn();
const countRedemptions = jest.fn();
// The per-user and cap checks read the claim rows as well as the redemptions:
// a use a checkout is holding is a use.
const countClaims = jest.fn();

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: findManyProducts },
    discount_codes: { findUnique: findUniqueCode },
    shops: { findMany: findManyShops },
    coupon_redemptions: { count: countRedemptions },
    coupon_claims: { count: countClaims, findMany: jest.fn().mockResolvedValue([]) },
  },
}));

import {
  PriceChangedError,
  revalidateSessionTotal,
} from "../../apps/order-service/src/utils/resolve-cart-pricing";

const product = {
  id: "p1",
  title: "Mug",
  shopId: "shop1",
  stock: 5,
  sale_price: 100,
  regular_price: 100,
  discount_codes: ["d1"],
};

const liveCode = {
  id: "d1",
  discountCode: "SAVE10",
  discountType: "percentage",
  discountValue: 10,
  sellerId: "s1",
  expiresAt: null,
  maxUses: null,
  perUserLimit: null,
  usedCount: 0,
};

const session = (over: Record<string, unknown> = {}) => ({
  cart: [{ id: "p1", quantity: 1 }],
  totalAmount: 90,
  coupon: { code: "SAVE10", discountAmount: 10 },
  ...over,
});

beforeEach(() => {
  findManyProducts.mockReset().mockResolvedValue([product]);
  findUniqueCode.mockReset().mockResolvedValue(liveCode);
  findManyShops.mockReset().mockResolvedValue([{ id: "shop1", sellerId: "s1" }]);
  countRedemptions.mockReset().mockResolvedValue(0);
  countClaims.mockReset().mockResolvedValue(0);
});

it("accepts a session whose coupon is still live and whose total matches", async () => {
  await expect(revalidateSessionTotal(session(), { userId: "u1" })).resolves.toBeUndefined();
});

it("refuses a session whose coupon was deleted mid-checkout", async () => {
  findUniqueCode.mockResolvedValue(null);
  await expect(revalidateSessionTotal(session(), { userId: "u1" })).rejects.toBeInstanceOf(
    PriceChangedError,
  );
});

it("refuses a session whose coupon expired mid-checkout", async () => {
  findUniqueCode.mockResolvedValue({ ...liveCode, expiresAt: new Date(Date.now() - 1000) });
  await expect(revalidateSessionTotal(session(), { userId: "u1" })).rejects.toBeInstanceOf(
    PriceChangedError,
  );
});

it("refuses a session whose coupon is now fully used", async () => {
  findUniqueCode.mockResolvedValue({ ...liveCode, maxUses: 5, usedCount: 5 });
  await expect(revalidateSessionTotal(session(), { userId: "u1" })).rejects.toBeInstanceOf(
    PriceChangedError,
  );
});

it("refuses a session whose coupon discount no longer matches the stored total", async () => {
  // The code is live but now discounts a smaller amount than the session froze.
  findUniqueCode.mockResolvedValue({ ...liveCode, discountType: "flat", discountValue: 5 });
  await expect(revalidateSessionTotal(session(), { userId: "u1" })).rejects.toBeInstanceOf(
    PriceChangedError,
  );
});

it("still checks the total when the session has no coupon", async () => {
  await expect(
    revalidateSessionTotal({ cart: [{ id: "p1", quantity: 1 }], totalAmount: 100, coupon: null }),
  ).resolves.toBeUndefined();
});

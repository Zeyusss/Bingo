// Money line arithmetic, pinned before it is moved into one helper.
//
// Four places in the order service sum quantity x sale_price: the cart subtotal
// (resolve-cart-pricing.ts), the coupon's eligible total (resolve-coupon.ts), and
// the two per-shop sums the order rows are written from (payment.ts). All four are
// unrounded raw sums, and each is turned into piasters by its own caller, which is
// how row 500's defect arose: the session total and the order rows were two
// roundings of the same raw sums and could disagree.
//
// These are today's numbers, not ideals. They exist so the move onto one helper can
// be shown to change no output: a failure here means the move changed an amount a
// buyer is charged or a shop is paid.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    shops: { findMany: jest.fn() },
    coupon_redemptions: { count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { resolveCartFromDb, sessionTotalFromSubtotal } from "../../apps/order-service/src/utils/resolve-cart-pricing";
import { resolveCouponFromDb } from "../../apps/order-service/src/utils/resolve-coupon";

const db = prisma as any;

// Two prices whose sum is not representable: 10.005 + 0.005 is 10.010000000000002
// in binary, measured, not worked out. Rounding each line first would give
// 10.01 + 0.01 = 10.02; the raw sum rounds to 10.01.
const NOISY_LINES = [
  { id: "p-a", quantity: 1, sale_price: 10.005 },
  { id: "p-b", quantity: 1, sale_price: 0.005 },
];

const product = (over: Record<string, unknown>) => ({
  title: "Mug",
  shopId: "shop-1",
  stock: 10,
  regular_price: 100,
  discount_codes: ["d1"],
  sizes: [] as string[],
  colors: [] as string[],
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findMany.mockResolvedValue([{ id: "shop-1", sellerId: "s1" }]);
  db.coupon_redemptions.count.mockResolvedValue(0);
});

describe("the cart subtotal (resolve-cart-pricing.ts)", () => {
  it("is the raw sum of quantity x sale_price, not a rounded one", async () => {
    db.products.findMany.mockResolvedValue(
      NOISY_LINES.map((l) => product({ id: l.id, sale_price: l.sale_price })),
    );

    const { subtotal } = await resolveCartFromDb(
      NOISY_LINES.map((l) => ({ id: l.id, quantity: l.quantity })),
    );

    expect(subtotal).toBe(10.010000000000002);
  });
});

describe("the coupon's eligible total (resolve-coupon.ts)", () => {
  it("caps a flat coupon on the raw sum, so two noisy lines are capped at one rounding", async () => {
    db.discount_codes.findUnique.mockResolvedValue({
      id: "d1", discountCode: "BIG", discountType: "flat", discountValue: 100,
      sellerId: "s1", expiresAt: null,
    });

    const coupon = await resolveCouponFromDb(
      "BIG",
      NOISY_LINES.map((l) => ({
        id: l.id, title: "Mug", shopId: "shop-1", quantity: l.quantity,
        sale_price: l.sale_price, regular_price: 100, discount_codes: ["d1"],
        selectedOptions: {}, personalizationData: null,
      })) as any,
    );

    // The raw sum capped at itself, rounded once. Per-line rounding would have
    // capped at 10.02.
    expect(coupon.discountAmount).toBe(10.01);
  });

  it("takes a percentage of the raw sum", async () => {
    db.discount_codes.findUnique.mockResolvedValue({
      id: "d1", discountCode: "TEN", discountType: "percentage", discountValue: 10,
      sellerId: "s1", expiresAt: null,
    });

    const coupon = await resolveCouponFromDb(
      "TEN",
      NOISY_LINES.map((l) => ({
        id: l.id, title: "Mug", shopId: "shop-1", quantity: l.quantity,
        sale_price: l.sale_price, regular_price: 100, discount_codes: ["d1"],
        selectedOptions: {}, personalizationData: null,
      })) as any,
    );

    expect(coupon.discountAmount).toBe(1);
  });
});

describe("the session total (sessionTotalFromSubtotal)", () => {
  it("rounds once, on both the coupon and the no-coupon path", () => {
    expect(sessionTotalFromSubtotal(29.849999999999998, null)).toBe(29.85);
    expect(sessionTotalFromSubtotal(29.849999999999998, { discountAmount: 2.98 })).toBe(26.87);
    expect(sessionTotalFromSubtotal(10.010000000000002, { discountAmount: 10.01 })).toBe(0);
    // A coupon worth more than the subtotal never makes the total negative.
    expect(sessionTotalFromSubtotal(5, { discountAmount: 20 })).toBe(0);
    // Already a piaster amount: unchanged.
    expect(sessionTotalFromSubtotal(60.25, null)).toBe(60.25);
  });
});

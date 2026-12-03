// Coupons: expired codes are refused, older codes without expiresAt keep working, amounts are capped.
const findUnique = jest.fn();
const findMany = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { discount_codes: { findUnique }, shops: { findMany } },
}));

import { resolveCouponFromDb } from "../../apps/order-service/src/utils/resolve-coupon";

const line = (over: Record<string, unknown> = {}) =>
  ({
    id: "p1", title: "Mug", shopId: "shop1", quantity: 2, sale_price: 50, regular_price: 50,
    discount_codes: ["d1"], selectedOptions: {}, personalizationData: null, ...over,
  }) as any;

const code = (over: Record<string, unknown> = {}) => ({
  id: "d1", discountCode: "SAVE10", discountType: "percentage", discountValue: 10,
  sellerId: "s1", expiresAt: null, ...over,
});

beforeEach(() => {
  findUnique.mockReset();
  findMany.mockReset().mockResolvedValue([{ id: "shop1", sellerId: "s1" }]);
});

it("refuses a code whose expiry date has passed", async () => {
  findUnique.mockResolvedValue(code({ expiresAt: new Date(Date.now() - 1000) }));
  await expect(resolveCouponFromDb("SAVE10", [line()])).rejects.toThrow("expired");
});

it("accepts a code that expires in the future", async () => {
  findUnique.mockResolvedValue(code({ expiresAt: new Date(Date.now() + 86400000) }));
  const r = await resolveCouponFromDb("SAVE10", [line()]);
  expect(r.discountAmount).toBe(10);
});

it("accepts an older code that has no expiry", async () => {
  findUnique.mockResolvedValue(code());
  expect((await resolveCouponFromDb("SAVE10", [line()])).discountAmount).toBe(10);
});

it("caps a flat discount at the line total", async () => {
  findUnique.mockResolvedValue(code({ discountType: "flat", discountValue: 500 }));
  expect((await resolveCouponFromDb("SAVE10", [line()])).discountAmount).toBe(100);
});

it("refuses a code from another seller's shop", async () => {
  findUnique.mockResolvedValue(code({ sellerId: "other" }));
  await expect(resolveCouponFromDb("SAVE10", [line()])).rejects.toThrow("No eligible product");
});

it("refuses non-string and oversized codes before querying", async () => {
  await expect(resolveCouponFromDb({ $ne: "" } as any, [line()])).rejects.toThrow();
  await expect(resolveCouponFromDb("x".repeat(101), [line()])).rejects.toThrow();
  expect(findUnique).not.toHaveBeenCalled();
});

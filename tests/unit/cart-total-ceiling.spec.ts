// The cart's total has a ceiling, because past it the arithmetic stops being exact.
//
// One line is bounded twice - quantity against stock, and a unit price capped at 1e6 EGP - so a line
// tops out at 1e12 EGP. Nothing bounds how many lines a cart holds, so the sum is bounded by the
// catalogue alone: at 91 maxed lines it passes 2^53 piastres, where `toPiastres`' rounding stops
// being exact. The failure is quiet - a few piastres off is still a plausible number, and every
// commission base and refund cap downstream inherits it.
//
// The fixtures build the totals directly rather than inventing thousands of rows: the subject here is
// the ceiling and the arithmetic at it, not how a cart gets that big.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: { findMany: jest.fn() } },
}));

import { ValidationError } from "@packages/error-handler";
import {
  MAX_CART_TOTAL_EGP,
  cartTotalCeilingMessage,
  cartTotalOverCeiling,
  sumLineAmounts,
  toPiastres,
} from "../../apps/order-service/src/utils/money";
import prisma from "@packages/libs/prisma";
import {
  resolveCartFromDb,
  sessionTotalFromSubtotal,
} from "../../apps/order-service/src/utils/resolve-cart-pricing";

// Maxed lines: 1e6 EGP a unit, 1e6 units of stock, so 1e12 EGP a line.
const maxedLines = (count: number) =>
  Array.from({ length: count }, () => ({ quantity: 1_000_000, sale_price: 1_000_000 }));

describe("the cart total ceiling", () => {
  it("is 1e13 EGP, and it is a total, not a line count", () => {
    expect(MAX_CART_TOTAL_EGP).toBe(1e13);
    expect(cartTotalOverCeiling(MAX_CART_TOTAL_EGP)).toBe(false);
    expect(cartTotalOverCeiling(MAX_CART_TOTAL_EGP + 1)).toBe(true);
    // A hundred cheap lines are arithmetically fine: the ceiling is on the money, not the count.
    expect(cartTotalOverCeiling(sumLineAmounts(Array.from({ length: 100 }, () => ({ quantity: 1, sale_price: 250 }))))).toBe(false);
  });

  it("refuses eleven maxed lines and prices ten exactly", () => {
    expect(sumLineAmounts(maxedLines(11))).toBe(1.1e13);
    expect(() => sessionTotalFromSubtotal(sumLineAmounts(maxedLines(11)), null)).toThrow(ValidationError);
    expect(() => sessionTotalFromSubtotal(sumLineAmounts(maxedLines(11)), null)).toThrow(/past the largest total/);
    // The ceiling itself is inside the exact range, so the refusal costs nothing that would work.
    expect(sessionTotalFromSubtotal(sumLineAmounts(maxedLines(10)), null)).toBe(1e13);
  });

  it("sits an order of magnitude inside the point where the piastre stops being exact", () => {
    // Where the ceiling comes from: 2^53 piastres is about 9.007e13 EGP, so 91 maxed lines is the
    // first count whose total cannot be represented to the piastre.
    expect(Number.isSafeInteger(91e12 * 100)).toBe(false);
    expect(Number.isSafeInteger(MAX_CART_TOTAL_EGP * 100)).toBe(true);
  });

  it("prices a cart just under it exactly, so the ceiling is a ceiling and not a haircut", () => {
    const justUnder = MAX_CART_TOTAL_EGP - 0.01;
    expect(cartTotalOverCeiling(justUnder)).toBe(false);
    // 9,999,999,999,999.99 EGP, to the piastre, with nothing rounded away.
    expect(sessionTotalFromSubtotal(justUnder, null)).toBe(9_999_999_999_999.99);
    expect(toPiastres(justUnder)).toBe(justUnder);
  });

  it("refuses at the resolver, where the subtotal is summed, and the ten-line control resolves", async () => {
    const line = (i: number) => ({
      id: `p${i}`,
      title: `Line ${i}`,
      shopId: "shop-1",
      stock: 1_000_000,
      sale_price: 1_000_000,
      regular_price: 1_000_000,
      discount_codes: [],
      sizes: [],
      colors: [],
      personalizationEnabled: false,
      personalizationRequired: false,
    });
    const cart = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ id: `p${i}`, quantity: 1_000_000 }));

    // The control: the same fixture, one line fewer, resolves and sums to the ceiling exactly.
    (prisma as any).products.findMany.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => line(i)),
    );
    await expect(resolveCartFromDb(cart(10))).resolves.toEqual({
      cart: expect.any(Array),
      subtotal: 1e13,
    });

    // One more line, and the resolver refuses before any total is drawn from it.
    (prisma as any).products.findMany.mockResolvedValue(
      Array.from({ length: 11 }, (_, i) => line(i)),
    );
    await expect(resolveCartFromDb(cart(11))).rejects.toThrow(ValidationError);
    await expect(resolveCartFromDb(cart(11))).rejects.toThrow(/past the largest total/);
  });

  it("refuses ninety lines at the unit-price cap, and passes the same ninety lines at cheap prices", async () => {
    // The pair the register closes the row on. Ninety lines is under any line-count cap a reviewer
    // would reach for, and the sum still crosses the ceiling - so the refusal cannot be a line count
    // wearing a total's clothes. The second half is the same cart, same ninety lines, priced so the
    // sum is nowhere near the ceiling: it must resolve and price, which is what proves the guard
    // reads the money and not the row count.
    const line = (i: number, price: number) => ({
      id: `p${i}`,
      title: `Line ${i}`,
      shopId: "shop-1",
      stock: 1_000_000,
      sale_price: price,
      regular_price: price,
      discount_codes: [],
      sizes: [],
      colors: [],
      personalizationEnabled: false,
      personalizationRequired: false,
    });
    const cart = Array.from({ length: 90 }, (_, i) => ({ id: `p${i}`, quantity: 1_000_000 }));

    // Ninety lines at the 1e6 EGP unit-price cap: 9e13 EGP, refused even though the count is small.
    (prisma as any).products.findMany.mockResolvedValue(
      Array.from({ length: 90 }, (_, i) => line(i, 1_000_000)),
    );
    await expect(resolveCartFromDb(cart)).rejects.toThrow(/past the largest total/);

    // The same ninety lines at 1 EGP a unit: 9e7 EGP, well inside the ceiling, and it prices.
    (prisma as any).products.findMany.mockResolvedValue(
      Array.from({ length: 90 }, (_, i) => line(i, 1)),
    );
    await expect(resolveCartFromDb(cart)).resolves.toEqual({
      cart: expect.any(Array),
      subtotal: 9e7,
    });
  });

  it("refuses rather than clamping, and says what to do about it", () => {
    const message = cartTotalCeilingMessage();
    // The fact in words a buyer can hold, and the one instruction they can act on.
    expect(message).toContain("past the largest total this marketplace will price");
    expect(message).toContain("Remove some lines");
    // The figure is the guard's business, not the buyer's: it stays in the constant, not in the
    // sentence, so a reader of the refusal is never handed fourteen digits to make nothing of.
    expect(message).not.toContain("10,000,000,000,000");
    expect(message).not.toContain(String(MAX_CART_TOTAL_EGP));
    // A clamp would return a number; this returns nothing at all.
    expect(() => sessionTotalFromSubtotal(MAX_CART_TOTAL_EGP * 2, null)).toThrow(ValidationError);
  });
});

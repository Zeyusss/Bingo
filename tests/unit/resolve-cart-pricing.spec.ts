// resolveCartFromDb: DB price resolution plus the per-line extras caps.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { resolveCartFromDb } from "../../apps/order-service/src/utils/resolve-cart-pricing";

const db = prisma as any;

const product = {
  id: "product-1",
  title: "Mug",
  shopId: "shop-1",
  stock: 10,
  sale_price: 50,
  regular_price: 80,
  discount_codes: [],
};

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([product]);
});

describe("resolveCartFromDb", () => {
  it("resolves DB prices and computes the subtotal", async () => {
    const { cart, subtotal } = await resolveCartFromDb([
      { id: "product-1", quantity: 2 },
    ]);
    expect(cart[0].sale_price).toBe(50);
    expect(subtotal).toBe(100);
  });

  it("charges the regular price when a stale sale price is above it", async () => {
    // A row left behind by a lowered regular price: 100 in sale_price, 80 regular.
    db.products.findMany.mockResolvedValue([{ ...product, sale_price: 100, regular_price: 80 }]);
    const { cart, subtotal } = await resolveCartFromDb([{ id: "product-1", quantity: 1 }]);
    expect(cart[0].sale_price).toBe(80);
    expect(subtotal).toBe(80);
  });

  it("accepts ordinary selectedOptions and personalizationData", async () => {
    const { cart } = await resolveCartFromDb([
      {
        id: "product-1",
        quantity: 1,
        selectedOptions: { color: "blue" },
        personalizationData: { text: "Happy birthday", instructions: "gift wrap" },
      },
    ]);
    expect(cart[0].selectedOptions).toEqual({ color: "blue" });
  });

  it("rejects oversized selectedOptions", async () => {
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, selectedOptions: { blob: "x".repeat(3000) } },
      ]),
    ).rejects.toThrow(/too large/);
  });

  it("rejects oversized personalizationData", async () => {
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, personalizationData: { blob: "x".repeat(5000) } },
      ]),
    ).rejects.toThrow(/too large/);
  });

  it("rejects extras that are not objects", async () => {
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, selectedOptions: "just a string" },
      ]),
    ).rejects.toThrow(/must be an object/);
  });

  // The cases below guard the pricing path itself: what a cart is allowed to
  // contain, and what the buyer is charged when it is. They were not covered
  // before, so a change to the resolver could have altered any of them
  // silently.
  it("rejects an empty cart", async () => {
    await expect(resolveCartFromDb([])).rejects.toThrow(/empty or invalid/);
  });

  it("rejects the same product twice instead of charging one of the lines", async () => {
    // Two lines with one id would resolve to two lines and one price each,
    // with no way to tell which quantity the stock check used.
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1 },
        { id: "product-1", quantity: 2 },
      ]),
    ).rejects.toThrow(/must include a valid product id/);
  });

  it("rejects a quantity that is not a whole number of at least one", async () => {
    for (const quantity of [0, -1, 1.5, NaN]) {
      await expect(
        resolveCartFromDb([{ id: "product-1", quantity }]),
      ).rejects.toThrow(/Invalid quantity for product Mug/);
    }
  });

  it("rejects a quantity above the stock left", async () => {
    await expect(
      resolveCartFromDb([{ id: "product-1", quantity: 11 }]),
    ).rejects.toThrow(/Insufficient stock for Mug. Only 10 available./);
  });

  it("rejects a product that is not in the catalogue", async () => {
    await expect(
      resolveCartFromDb([{ id: "product-9", quantity: 1 }]),
    ).rejects.toThrow(/unavailable or does not exist/);
  });

  it("measures the extras cap in UTF-8 bytes, not characters", async () => {
    // Arabic is two bytes per character: 1,200 characters is 2,400 bytes, over
    // the 2,048 cap, even though it is 1,200 characters long.
    const arabic = "\u0645\u0631\u062d\u0628\u0627".repeat(240);
    expect(arabic.length).toBe(1200);
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, selectedOptions: { note: arabic } },
      ]),
    ).rejects.toThrow(/too large/);

    // Under the cap it goes through untouched.
    const short = "\u0645\u0631\u062d\u0628\u0627".repeat(100);
    const { cart } = await resolveCartFromDb([
      { id: "product-1", quantity: 1, selectedOptions: { note: short } },
    ]);
    expect(cart[0].selectedOptions).toEqual({ note: short });
  });
});

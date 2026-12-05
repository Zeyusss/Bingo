// resolveCartFromDb: DB price resolution plus the per-line extras caps.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  resolveCartFromDb,
  serializeCartForSessionCompare,
} from "../../apps/order-service/src/utils/resolve-cart-pricing";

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
  it("resolves two sizes of one product as two lines", async () => {
    // The guard used to compare the number of distinct product ids with the
    // number of lines, so a shirt in M and L was refused as an invalid id.
    const { cart, subtotal } = await resolveCartFromDb([
      { id: "product-1", quantity: 1, variantKey: "size=M" },
      { id: "product-1", quantity: 2, variantKey: "size=L" },
    ]);

    expect(cart).toHaveLength(2);
    expect(cart.map((line) => line.variantKey)).toEqual(["size=M", "size=L"]);
    expect(subtotal).toBe(150);
  });

  it("still refuses the same line sent twice", async () => {
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, variantKey: "size=M" },
        { id: "product-1", quantity: 1, variantKey: "size=M" },
      ]),
    ).rejects.toThrow(/same item is in the cart twice/i);
  });

  it("checks stock against the total the cart asks for, not per line", async () => {
    // Two sizes of a product with 3 in stock: 2 + 2 passes line by line.
    db.products.findMany.mockResolvedValue([{ ...product, stock: 3 }]);

    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 2, variantKey: "size=M" },
        { id: "product-1", quantity: 2, variantKey: "size=L" },
      ]),
    ).rejects.toThrow(/Only 3 available/);
  });

  it("treats a missing variantKey as the option-less line", async () => {
    const { cart } = await resolveCartFromDb([{ id: "product-1", quantity: 1 }]);
    expect(cart[0].variantKey).toBe("");
  });
});

describe("serializeCartForSessionCompare", () => {
  const line = (variantKey: string, quantity: number) => ({
    id: "product-1",
    title: "Shirt",
    shopId: "shop-1",
    quantity,
    sale_price: 50,
    regular_price: 80,
    discount_codes: [],
    selectedOptions: {},
    personalizationData: null,
    variantKey,
  });

  it("keeps two sizes of one product in a stable order", async () => {
    const forward = serializeCartForSessionCompare([
      line("size=M", 1),
      line("size=L", 2),
    ]);
    const backward = serializeCartForSessionCompare([
      line("size=L", 2),
      line("size=M", 1),
    ]);

    expect(forward).toBe(backward);
  });

  it("compares a cart stored before variants existed equal to itself", async () => {
    // The stored session cart has no variantKey at all; the fresh resolve of
    // the same cart carries "". The two have to match, or every checkout that
    // started before the deploy is told the price changed.
    const stored = [
      {
        id: "product-1",
        title: "Shirt",
        shopId: "shop-1",
        quantity: 1,
        sale_price: 50,
        regular_price: 80,
        discount_codes: [],
        selectedOptions: {},
        personalizationData: null,
      } as any,
    ];

    expect(serializeCartForSessionCompare(stored)).toBe(
      serializeCartForSessionCompare([line("", 1)]),
    );
  });
});

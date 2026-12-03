// The cart resolver is what stops client-supplied prices: quantities must be
// whole and in stock, products must be buyable, prices always come from the DB.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: { findMany: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { resolveCartFromDb } from "../../apps/order-service/src/utils/resolve-cart-pricing";

const db = prisma as any;
const mug = {
  id: "p1",
  title: "Mug",
  shopId: "shop-1",
  stock: 5,
  sale_price: 80,
  regular_price: 100,
  discount_codes: [],
};

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([mug]);
});

describe("resolveCartFromDb", () => {
  it("prices from the database and totals the lines", async () => {
    const { cart, subtotal } = await resolveCartFromDb([
      { id: "p1", quantity: 2 },
    ]);
    expect(cart[0].sale_price).toBe(80);
    expect(subtotal).toBe(160);
  });

  it("falls back to the regular price when there is no sale price", async () => {
    db.products.findMany.mockResolvedValue([{ ...mug, sale_price: null }]);
    const { cart } = await resolveCartFromDb([{ id: "p1", quantity: 1 }]);
    expect(cart[0].sale_price).toBe(100);
  });

  it("refuses an empty cart", async () => {
    await expect(resolveCartFromDb([])).rejects.toThrow("empty or invalid");
  });

  it("refuses duplicate product ids", async () => {
    await expect(
      resolveCartFromDb([{ id: "p1" }, { id: "p1" }]),
    ).rejects.toThrow("valid product id");
  });

  it("refuses non-integer and zero quantities", async () => {
    await expect(
      resolveCartFromDb([{ id: "p1", quantity: 1.5 }]),
    ).rejects.toThrow("Invalid quantity");
    await expect(
      resolveCartFromDb([{ id: "p1", quantity: 0 }]),
    ).rejects.toThrow("Invalid quantity");
  });

  it("refuses more than the stock", async () => {
    await expect(
      resolveCartFromDb([{ id: "p1", quantity: 6 }]),
    ).rejects.toThrow("Insufficient stock");
  });

  it("refuses a product the database did not return", async () => {
    await expect(
      resolveCartFromDb([{ id: "missing", quantity: 1 }]),
    ).rejects.toThrow("unavailable or does not exist");
  });

  it("asks the database only for buyable products", async () => {
    await resolveCartFromDb([{ id: "p1", quantity: 1 }]);
    expect(db.products.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isDeleted: { not: true },
          status: "Active",
        }),
      }),
    );
  });
});

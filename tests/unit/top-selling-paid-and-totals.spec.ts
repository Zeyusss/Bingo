// Rows 274 and 260 in one file, because the second sums what the first changes.
//
// 274: the top-selling query read order_items with a product filter and nothing
// else, so the lines of an abandoned, cancelled or unpaid order counted as sold
// units and as revenue. A missing clause is invisible in a screenshot, so the
// first test pins the clause itself.
//
// 260: the card printed "Total Revenue" and "Units Sold" by reducing over the
// five products the endpoint returned, so a shop with more than five products
// read a fraction of its revenue under a card that says Total. The summary is the
// server's now, over every product with a sale.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { saleOrderWhere } from "@packages/utils/order-status";
import { fetchShopTopSellingProducts } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;

const product = (id: string) => ({
  id,
  title: `Product ${id}`,
  category: "Category",
  ratings: 4.5,
  images: [{ url: `https://cdn.example/${id}.png` }],
});

const SIX = ["a", "b", "c", "d", "e", "f"];

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.products.findMany.mockResolvedValue(SIX.map(product));
  db.order_items.findMany.mockResolvedValue([]);
});

describe("row 274: only a paid order's lines are sold units", () => {
  it("asks for lines whose order is paid and not deleted", async () => {
    await fetchShopTopSellingProducts("seller-1");
    const where = db.order_items.findMany.mock.calls[0][0].where;
    expect(where.productId).toEqual({ in: SIX });
    // The shared predicate, not a hand-spelled copy of it: two spellings of this
    // question is how one site counts a soft-deleted paid order and another does not.
    expect(where.order).toEqual(saleOrderWhere());
    expect(where.order).toEqual({ status: "Paid", isDeleted: false });
  });
});

describe("row 260: the totals are the shop's, not the five on screen", () => {
  it("sums every product with a sale and still returns only five rows", async () => {
    db.order_items.findMany.mockResolvedValue([
      { productId: "a", quantity: 2, price: 100 },
      { productId: "b", quantity: 1, price: 50 },
      { productId: "c", quantity: 3, price: 10 },
      { productId: "d", quantity: 1, price: 5 },
      { productId: "e", quantity: 1, price: 4 },
      { productId: "f", quantity: 10, price: 1 },
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");

    // Five rows, the highest revenue first: a=200, b=50, c=30, f=10, d=5, e=4.
    expect(result.items.map((item) => item.id)).toEqual(["a", "b", "c", "f", "d"]);
    // The totals are over all six, including the two that did not make the list.
    expect(result.totalSold).toBe(18);
    expect(result.totalRevenue).toBe(299);
    expect(result.productsWithSales).toBe(6);
  });

  it("reports zero rather than nothing when the shop has no sales yet", async () => {
    const result = await fetchShopTopSellingProducts("seller-1");
    expect(result.items).toEqual([]);
    expect(result.totalRevenue).toBe(0);
    expect(result.totalSold).toBe(0);
    expect(result.productsWithSales).toBe(0);
  });

  it("returns the empty summary when the seller has no shop", async () => {
    db.shops.findUnique.mockResolvedValue(null);
    const result = await fetchShopTopSellingProducts("seller-1");
    expect(result).toEqual({
      items: [],
      totalRevenue: 0,
      totalSold: 0,
      productsWithSales: 0,
    });
    expect(db.order_items.findMany).not.toHaveBeenCalled();
  });
});

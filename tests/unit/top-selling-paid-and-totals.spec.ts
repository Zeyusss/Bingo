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

// A line on an order that kept its whole value: the money fields the card's net
// arithmetic reads are selected from the order, so a fixture without them would
// read as an order that kept nothing.
const paidLine = (productId: string, quantity: number, price: number) => ({
  productId,
  quantity,
  price,
  order: {
    id: `o-${productId}`,
    total: quantity * price,
    refundedMinor: null,
    refundStatus: null,
    refundUnattributedAt: null,
    isDeleted: false,
    platformFeeMinor: 0,
    paymentMethod: "card",
  },
});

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
      paidLine("a", 2, 100),
      paidLine("b", 1, 50),
      paidLine("c", 3, 10),
      paidLine("d", 1, 5),
      paidLine("e", 1, 4),
      paidLine("f", 10, 1),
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
    expect(result.refundsTotal).toBe(0);
  });

  it("returns the empty summary when the seller has no shop", async () => {
    db.shops.findUnique.mockResolvedValue(null);
    const result = await fetchShopTopSellingProducts("seller-1");
    expect(result).toEqual({
      items: [],
      totalRevenue: 0,
      // Rows 721: the response carries the gross and the refunds the card names
      // beside the net figure, so the empty summary carries them too.
      grossRevenue: 0,
      refundsTotal: 0,
      totalSold: 0,
      productsWithSales: 0,
      refundsTotal: 0,
    });
    expect(db.order_items.findMany).not.toHaveBeenCalled();
  });
});

describe("the card's money is net of refunds", () => {
  it("subtracts a refund from the line and reports the part it took out", async () => {
    db.order_items.findMany.mockResolvedValue([
      // 100 EGP of lines on one order, 40 EGP handed back: the line keeps 60.
      {
        productId: "a",
        quantity: 1,
        price: 100,
        order: {
          id: "o1",
          total: 100,
          refundedMinor: 4000,
          refundStatus: "refunded",
          refundUnattributedAt: null,
          isDeleted: false,
          platformFeeMinor: 0,
          paymentMethod: "card",
        },
      },
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(result.items[0].revenue).toBeCloseTo(60);
    expect(result.totalRevenue).toBeCloseTo(60);
    expect(result.refundsTotal).toBeCloseTo(40);
    // Units are units: a refund does not un-sell the mug.
    expect(result.totalSold).toBe(1);
  });

  it("keeps a line whole when its order took nothing back", async () => {
    db.order_items.findMany.mockResolvedValue([paidLine("a", 2, 100)]);

    const result = await fetchShopTopSellingProducts("seller-1");

    expect(result.totalRevenue).toBeCloseTo(200);
    expect(result.refundsTotal).toBeCloseTo(0);
  });
});

describe("the per-product figures are allocated, not measured", () => {
  it("splits one line's full refund across both lines by value", async () => {
    // Two lines of equal value on one order, and the refund was for the bowl.
    // A refund is recorded on the order, never on a line, so there is no way to
    // say which item it was - the card divides it by value, which is why its
    // caption says "allocated by line value". This case is written down so the
    // next reader meets the judgement here rather than in a support ticket.
    db.order_items.findMany.mockResolvedValue([
      {
        productId: "a",
        quantity: 1,
        price: 100,
        order: {
          id: "o1",
          total: 200,
          refundedMinor: 10000,
          refundStatus: "refunded",
          refundUnattributedAt: null,
          isDeleted: false,
          platformFeeMinor: 0,
          paymentMethod: "card",
        },
      },
      {
        productId: "b",
        quantity: 1,
        price: 100,
        order: {
          id: "o1",
          total: 200,
          refundedMinor: 10000,
          refundStatus: "refunded",
          refundUnattributedAt: null,
          isDeleted: false,
          platformFeeMinor: 0,
          paymentMethod: "card",
        },
      },
    ]);

    const result = await fetchShopTopSellingProducts("seller-1");
    const byId = Object.fromEntries(result.items.map((row) => [row.id, row]));

    // The bowl was refunded in full and still keeps 50; the mug was not refunded
    // and loses 50. That is the allocation, and it is the number a seller sees.
    expect(byId["a"].revenue).toBeCloseTo(50);
    expect(byId["b"].revenue).toBeCloseTo(50);
    expect(result.totalRevenue).toBeCloseTo(100);
    expect(result.refundsTotal).toBeCloseTo(100);
    // Both units still sold: the money went back, the sale did not un-happen.
    expect(result.totalSold).toBe(2);
  });
});

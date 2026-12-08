// Row 940. The trending badge was the smallest money figure in the product that
// was still built on the wrong question.
//
// getTrendingProducts counts this week's order_items for orders matching
// saleOrderWhere(), and a refund leaves the order's status alone - the order stays
// Paid. packages/utils/order-status.ts says so itself: any figure filtered by that
// constant still includes money that was given back, and the question is open. The
// badge did not answer it, so a product whose every sale was returned wore
// "trending" and took a top-trending slot from one that sold.
//
// The answer here: an order that kept nothing contributes no units, because a unit
// that came back did not sell. An order that kept something still counts all of its
// units - the badge answers "did people buy this", and a partial refund says they
// did.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn(), count: jest.fn() },
    sellers: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getTrendingProducts } from "../../apps/product-service/src/controllers/product/home";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();

const PRODUCT = {
  id: "p1",
  title: "Rug",
  category: "home",
  ratings: 4,
  images: [],
  stock: 3,
  status: "Active",
};

const sold = (input: { quantity: number; total: number; refundedMinor: number | null; refundStatus?: string | null }) => ({
  productId: "p1",
  quantity: input.quantity,
  order: {
    status: "Paid",
    createdAt: new Date(),
    total: input.total,
    refundedMinor: input.refundedMinor,
    refundStatus: input.refundStatus ?? null,
    refundUnattributedAt: null,
    isDeleted: false,
    platformFeeMinor: 0,
    paymentMethod: "card",
  },
});

const answer = async () => {
  const res = makeRes();
  await getTrendingProducts({ query: {} } as any, res, next);
  return res.json.mock.calls[0][0];
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
  db.shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
  db.products.findMany.mockResolvedValue([PRODUCT]);
  db.products.count.mockResolvedValue(1);
  db.order_items.findMany.mockResolvedValue([]);
});

it("does not count the units of an order that gave everything back", async () => {
  // Two units, both returned: the order kept nothing, so nothing sold.
  db.order_items.findMany.mockResolvedValue([
    sold({ quantity: 2, total: 200, refundedMinor: 20000, refundStatus: "refunded" }),
  ]);

  const payload = await answer();

  expect(payload.trending.trendingProductsCount).toBe(0);
  expect(payload.trending.totalWeeklySales).toBe(0);
  expect(payload.trending.topTrendingProducts).toEqual([]);
  expect(payload.products[0].weeklySales).toBe(0);
  expect(payload.products[0].isTrending).toBe(false);
});

it("counts the units of an order that kept its money", async () => {
  db.order_items.findMany.mockResolvedValue([
    sold({ quantity: 2, total: 200, refundedMinor: null }),
  ]);

  const payload = await answer();

  expect(payload.trending.trendingProductsCount).toBe(1);
  expect(payload.trending.totalWeeklySales).toBe(2);
  expect(payload.products[0].weeklySales).toBe(2);
  expect(payload.products[0].isTrending).toBe(true);
});

it("still counts an order that kept part of it", async () => {
  // 50 of 200 went back: the buyer kept the product, so the badge does too.
  db.order_items.findMany.mockResolvedValue([
    sold({ quantity: 2, total: 200, refundedMinor: 5000, refundStatus: "refunded" }),
  ]);

  const payload = await answer();

  expect(payload.products[0].weeklySales).toBe(2);
  expect(payload.products[0].isTrending).toBe(true);
});

it("asks the database for the money columns it reads", async () => {
  // Without these the read cannot tell a refunded order from a kept one, and every
  // unit would look kept - the fake would answer while the query told it nothing.
  await answer();

  const select = db.order_items.findMany.mock.calls[0][0].include.order.select;
  expect(select.total).toBe(true);
  expect(select.refundedMinor).toBe(true);
  expect(select.refundStatus).toBe(true);
  expect(select.refundUnattributedAt).toBe(true);
});

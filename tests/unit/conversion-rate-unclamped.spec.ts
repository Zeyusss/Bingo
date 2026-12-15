// The seller's conversion rate was clamped at 100, which hid the only thing it
// could usefully say.
//
// Row 409. The card divided paid orders by `shopAnalytics.totalVisitors` and
// clamped the result, so a ratio above 100% printed as a perfect score. The
// denominator is unique signed-in visitors - the visitor upsert requires a user
// id, so anonymous traffic is never counted - which is exactly why the ratio can
// exceed 100% and why hiding it hides the tracking gap.
//
// The fix is the clamp coming out and the card naming the population it counts.
// These tests pin the arithmetic and the label.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    products: { count: jest.fn() },
    orders: { count: jest.fn(), findMany: jest.fn(), aggregateRaw: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;

beforeEach(() => {
  jest.clearAllMocks();
  // The shop, then the ratings lookup.
  db.shops.findUnique
    .mockResolvedValueOnce({
      id: "shop-1",
      isDeleted: false,
      sellers: { isVerified: true, isBlocked: false, isDeleted: false },
    })
    .mockResolvedValue({ ratings: 4.5 });
  db.products.count.mockResolvedValue(5);
  db.orders.count.mockResolvedValue(1);
  // The shop scope's raw read: this shop's orders are all keyed as ObjectId, so the anomalous
  // set is empty. What a shop keyed both ways does is pinned in
  // seller-dashboard-both-shop-key-types.spec.ts.
  db.orders.aggregateRaw.mockResolvedValue([]);
  // The rows behind the revenue card. The conversion numerator is counted from
  // these, not from a second query, so the two figures cannot disagree.
  db.orders.findMany.mockResolvedValue([{ total: 1000 }]);
  db.shopAnalytics.findUnique.mockResolvedValue({ totalVisitors: 2 });
});

it("shows a rate above 100% instead of clamping it to a perfect score", async () => {
  // Three paid orders worth money, two unique signed-in visitors: 150%.
  db.orders.findMany.mockResolvedValue([{ total: 500 }, { total: 500 }, { total: 500 }]);

  const stats = await fetchShopStats("seller-1");

  // The old arithmetic: Math.round(Math.min(150, 100)) = 100.
  expect(stats.conversionRate).toBe(150);
});

it("still rounds the ordinary case", async () => {
  db.orders.findMany.mockResolvedValue([{ total: 300 }]);

  const stats = await fetchShopStats("seller-1");

  // One order over two visitors is 50%.
  expect(stats.conversionRate).toBe(50);
});

// Row 452. A refunded order keeps the status Paid, so counting every Paid row
// counted money that had gone back: 150% where the revenue card beside it showed
// two sales.
it("counts an order only when it is worth money on the revenue card", async () => {
  db.orders.findMany.mockResolvedValue([
    { total: 300, refundedMinor: 0, refundStatus: null, refundUnattributedAt: null },
    { total: 300, refundedMinor: 30000, refundStatus: "refunded", refundUnattributedAt: null },
    { total: 300, refundedMinor: 0, refundStatus: null, refundUnattributedAt: null },
  ]);

  const stats = await fetchShopStats("seller-1");

  // Two sales over two visitors: 100, not the 150 the raw Paid count gave.
  expect(stats.conversionRate).toBe(100);
});

it("still counts a partly refunded order, which kept money", async () => {
  db.orders.findMany.mockResolvedValue([
    { total: 300, refundedMinor: 10000, refundStatus: "refunded", refundUnattributedAt: null },
  ]);

  const stats = await fetchShopStats("seller-1");

  expect(stats.conversionRate).toBe(50);
});

it("drops an order whose refund cannot be attributed", async () => {
  db.orders.findMany.mockResolvedValue([
    { total: 300, refundedMinor: null, refundStatus: "refunded", refundUnattributedAt: new Date() },
  ]);

  const stats = await fetchShopStats("seller-1");

  expect(stats.conversionRate).toBe(0);
});

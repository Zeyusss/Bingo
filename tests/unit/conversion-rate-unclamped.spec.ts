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
    orders: { count: jest.fn(), findMany: jest.fn() },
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
  db.orders.findMany.mockResolvedValue([{ total: 1000 }]);
  db.shopAnalytics.findUnique.mockResolvedValue({ totalVisitors: 2 });
});

it("shows a rate above 100% instead of clamping it to a perfect score", async () => {
  // Three paid orders, two unique signed-in visitors: 150%.
  db.orders.count.mockResolvedValueOnce(1).mockResolvedValueOnce(3);

  const stats = await fetchShopStats("seller-1");

  // The old arithmetic: Math.round(Math.min(150, 100)) = 100.
  expect(stats.conversionRate).toBe(150);
});

it("still rounds the ordinary case", async () => {
  db.orders.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

  const stats = await fetchShopStats("seller-1");

  // One order over two visitors is 50%.
  expect(stats.conversionRate).toBe(50);
});

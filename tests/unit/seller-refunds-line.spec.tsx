/**
 * @jest-environment jsdom
 */
// Row 407, the second half. The seller's revenue is net of refunds, which is the
// figure they are paid on - but a net figure on its own gives no reason for being
// lower than the totals printed on the rows beside it, and "after refunds" with no
// amount cannot be told apart from one refund or ten. So the amount that went back
// travels with the net figure and is named under it, on the payments page and on
// the dashboard card that shows the same number (Zeyad, 2026-12-07: a seller has
// to see what they will actually receive, with the refunds as their own line).
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    products: { count: jest.fn() },
    orders: { count: jest.fn(), findMany: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
  },
}));

let stats: any = {};
jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useSystemStats: () => ({ data: stats, isLoading: false, error: null, refetch: () => undefined }),
}));

import prisma from "@packages/libs/prisma";
import { fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";
import { MetricsOverview } from "../../apps/seller-ui/src/shared/components/dashboard/MetricsOverview";

const db = prisma as any;

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({
    id: "shop1",
    isDeleted: false,
    sellers: { isVerified: true, isBlocked: false, isDeleted: false },
    ratings: 4.5,
  });
  db.products.count.mockResolvedValue(0);
  db.orders.count.mockResolvedValue(0);
  db.shopAnalytics.findUnique.mockResolvedValue({ totalVisitors: 0 });
});

describe("the dashboard's revenue figure carries its refunds", () => {
  it("reports what went back beside what was kept", async () => {
    db.orders.findMany.mockResolvedValue([
      { total: 1000, refundedMinor: null, refundStatus: null, refundUnattributedAt: null },
      // A fully refunded order keeps `Paid`, so it is in the set and worth nothing.
      { total: 400, refundedMinor: 40000, refundStatus: "refunded", refundUnattributedAt: null },
    ]);

    const result: any = await fetchShopStats("seller-1");

    expect(result.totalRevenue).toBe(1000);
    expect(result.refundsTotal).toBe(400);
  });

  it("leaves out an order whose refund it cannot attribute, and says so (row 939)", async () => {
    // refundUnattributedAt set with no amount: netRevenueOf refuses to call the
    // order revenue at all, so `total - net` used to read the whole 500 as
    // refunded. The amount that went back is exactly what nobody could attribute,
    // so the order is out of both figures and the flag says so - which is what the
    // top-selling card in the same response already does.
    db.orders.findMany.mockResolvedValue([
      { total: 1000, refundedMinor: null, refundStatus: null, refundUnattributedAt: null },
      { total: 500, refundedMinor: null, refundStatus: "refunded", refundUnattributedAt: new Date() },
    ]);

    const result: any = await fetchShopStats("seller-1");

    expect(result.totalRevenue).toBe(1000);
    expect(result.refundsTotal).toBe(0);
    expect(result.refundsUnattributed).toBe(true);
  });

  it("still reports a chargeback at risk on such an order", async () => {
    // At risk is about the dispute, not about attribution: the bank may take this
    // money whether or not the refund behind it was ever attributed to an order.
    db.orders.findMany.mockResolvedValue([
      { total: 500, refundedMinor: null, refundStatus: "disputed", refundUnattributedAt: new Date() },
    ]);

    const result: any = await fetchShopStats("seller-1");

    expect(result.atRiskTotal).toBe(500);
    expect(result.refundsUnattributed).toBe(true);
  });

  it("does not call a committed-but-unsettled refund money returned", async () => {
    // The writer reserves the whole total under a status that is not "refunded":
    // the money has not moved, so the net figure keeps it and there is no refund
    // to report.
    db.orders.findMany.mockResolvedValue([
      { total: 500, refundedMinor: 50000, refundStatus: "manual_pending", refundUnattributedAt: null },
    ]);

    const result: any = await fetchShopStats("seller-1");

    expect(result.totalRevenue).toBe(500);
    expect(result.refundsTotal).toBe(0);
  });
});

describe("the revenue card names the refunds", () => {
  it("says what came back when something did", () => {
    stats = {
      totalProducts: 1,
      activeListings: 1,
      ordersToday: 0,
      totalRevenue: 1000,
      refundsTotal: 400,
      conversionRate: 0,
      averageRating: 0,
    };
    const html = renderToStaticMarkup(React.createElement(MetricsOverview));

    expect(html).toContain("1,000.00 EGP");
    expect(html).toContain("net of 400.00 EGP refunds");
  });

  it("names the population it left out when a refund could not be attributed", () => {
    stats = {
      totalProducts: 1,
      activeListings: 1,
      ordersToday: 0,
      totalRevenue: 1000,
      refundsTotal: 0,
      refundsUnattributed: true,
      conversionRate: 0,
      averageRating: 0,
    };
    const html = renderToStaticMarkup(React.createElement(MetricsOverview));

    expect(html).toContain("leaving out refunds it could not attribute to an order");
  });

  it("keeps the plain label when nothing did", () => {
    stats = {
      totalProducts: 1,
      activeListings: 1,
      ordersToday: 0,
      totalRevenue: 1000,
      refundsTotal: 0,
      conversionRate: 0,
      averageRating: 0,
    };
    const html = renderToStaticMarkup(React.createElement(MetricsOverview));

    expect(html).toContain("All time earnings");
    expect(html).not.toContain("refunds");
  });
});

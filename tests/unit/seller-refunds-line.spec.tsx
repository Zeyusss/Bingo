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
    orders: { count: jest.fn(), findMany: jest.fn(), aggregateRaw: jest.fn() },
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

// The wallet reading the card is given: one balance, so a case about another card
// is not also a case about whether the wallet answered.
const WALLET = { state: "read", availableMinor: 150000, releaseDelayDays: 7 } as const;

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
  // The shop scope's raw read: this shop's orders are all keyed as ObjectId, so the anomalous
  // set is empty. What a shop keyed both ways does is pinned in
  // seller-dashboard-both-shop-key-types.spec.ts.
  db.orders.aggregateRaw.mockResolvedValue([]);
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

// The value is now two spans - a figure that must not break and a unit that may fall to the
// next line - so the HTML string has no "1,000.00 EGP" in it even though the sentence a person
// reads is unchanged. Read the text off the markup instead of the tags: if the space between the
// figure and the unit ever goes missing this still fails, because "1,000.00EGP" is not "1,000.00 EGP".
const visibleText = (html: string): string =>
  html
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();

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
    const html = renderToStaticMarkup(React.createElement(MetricsOverview, { wallet: WALLET }));

    // Both halves: the headline reads as earnings, and the deduction is named with its amount.
    // A card that says a deduction happened without saying how much has traded row 407's
    // sentence for a weaker one, which is what this case exists to catch.
    expect(visibleText(html)).toContain("Your earnings");
    expect(visibleText(html)).toContain("1,000.00 EGP");
    // Refunds only: this fixture carries no chargeback loss (row 1366).
    expect(visibleText(html)).toContain("net of 400.00 EGP in refunds, before fees");
  });

  it("claims no amount when nothing came back, and keeps the gross figure off the headline", () => {
    stats = {
      totalProducts: 1,
      activeListings: 1,
      ordersToday: 0,
      totalRevenue: 1000,
      refundsTotal: 0,
      conversionRate: 0,
      averageRating: 0,
    };
    const html = renderToStaticMarkup(React.createElement(MetricsOverview, { wallet: WALLET }));
    const text = visibleText(html);

    // The behaviour this case pins is unchanged: with nothing refunded there is no amount to
    // name, and the fee-inclusive figure is never the headline. What moved is where that
    // figure sits - it is a supporting row now, named revenue before fees, under a headline
    // that says "Your earnings" and shows the earning rather than the revenue (row 1820).
    expect(text).toContain("revenue before fees: 1,000.00 EGP");
    expect(text).not.toContain("net of");
    expect(text).toContain("Your earnings");
    expect(text).not.toContain("Total Revenue");
  });
});

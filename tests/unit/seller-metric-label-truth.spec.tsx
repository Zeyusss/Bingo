/**
 * @jest-environment jsdom
 */
// Rows 1820 and 737. Both cards on the seller dashboard described a figure they do
// not show: "All time earnings" over a total that still carries the platform fee,
// and "Paid orders per signed-in visitor" over a numerator that is orders worth
// money after refunds. The numbers were right; the words were about a different
// number. These cases pin the words to the figure, so a later change to either has
// to move both.
//
// The deduction the revenue card names is not refunds alone: `refundsTotal` is
// gross minus `totalRevenue`, and `reportedRevenueOf` subtracts a chargeback loss
// too, so one figure can hold both. The composition case at the bottom is the
// reviewer's render: two paid orders, 200.00 refunded on one and a 100.00
// chargeback loss on the other, and a card that would have called all 300.00
// refunds.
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
// The two neighbours on the same screen. Their figures are net of refunds and do
// not deduct a recorded chargeback loss, which is the one deduction no figure on
// the dashboard names unless the words do.
let revenue: any = [];
jest.mock("@nivo/line", () => ({ __esModule: true, ResponsiveLine: () => null }));
jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useSystemStats: () => ({ data: stats, isLoading: false, error: null, refetch: () => undefined }),
  useRevenueData: () => ({ data: revenue, isLoading: false, error: null, refetch: () => undefined }),
}));

import prisma from "@packages/libs/prisma";
import { fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";
import { MetricsOverview } from "../../apps/seller-ui/src/shared/components/dashboard/MetricsOverview";
import RevenueChart from "../../apps/seller-ui/src/shared/components/dashboard/RevenueChart";

const db = prisma as any;

const visibleText = (html: string): string =>
  html
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();

const base = {
  totalProducts: 1,
  activeListings: 1,
  ordersToday: 0,
  totalRevenue: 2700,
  refundsTotal: 0,
  conversionRate: 10,
  averageRating: 4.5,
};

const render = (overrides: Record<string, unknown> = {}): string => {
  stats = { ...base, ...overrides };
  return visibleText(renderToStaticMarkup(React.createElement(MetricsOverview)));
};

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

describe("the revenue card says which side of the platform fee its figure is on", () => {
  it("does not offer the fee-inclusive total as earnings", () => {
    // The three-order case from the row: 2,700.00 is what the shop took after
    // refunds, and 2,430.00 is what the seller is paid once the fee is taken. The
    // card prints the first and must not describe it with a word for the second.
    const text = render({ totalRevenue: 2700, refundsTotal: 0 });

    expect(text).toContain("2,700.00 EGP");
    expect(text).toContain("before fees");
    expect(text).not.toContain("earnings");
  });

  it("names the deduction and the fee together when something came back", () => {
    const text = render({ totalRevenue: 2300, refundsTotal: 400 });

    expect(text).toContain("net of 400.00 EGP in refunds and chargebacks, before fees");
  });

  it("keeps the fee clause below zero, where the line explains the deduction instead", () => {
    const text = render({ totalRevenue: -100, refundsTotal: 400 });

    expect(text).toContain(
      "refunds and chargebacks 400.00 EGP on 300.00 EGP of orders, before fees"
    );
  });
});

describe("the conversion card names the population it counts", () => {
  it("does not claim a count of paid orders", () => {
    // A fully refunded order keeps status Paid but drops out of the numerator
    // (`netRevenueOf(order) > 0`), so "Paid orders" was a count the number is not.
    const text = render({ conversionRate: 10 });

    expect(text).toContain("Orders worth money after refunds, per signed-in visitor");
    expect(text).not.toContain("Paid orders per signed-in visitor");
  });
});

describe("the deduction is not called refunds when part of it is a chargeback loss", () => {
  it("names both, from the figures the server actually sends", async () => {
    // The reviewer's account: one order with 200.00 refunded, one carrying a
    // 100.00 chargeback loss. `refundsTotal` is 300.00 because it is gross minus
    // `totalRevenue`, and `totalRevenue` already lost the 100.00 - so a card that
    // says "net of 300.00 EGP refunds" tells the seller a third of it went back to
    // a buyer when it was taken by a bank.
    db.orders.findMany.mockResolvedValue([
      { total: 1000, refundedMinor: 20000, refundStatus: "refunded", refundUnattributedAt: null },
      { total: 850, refundedMinor: null, refundStatus: null, refundUnattributedAt: null, chargebackLostMinor: 10000 },
    ]);

    const result: any = await fetchShopStats("seller-1");

    expect(result.totalRevenue).toBe(1550);
    expect(result.refundsTotal).toBe(300);

    const text = render(result);

    expect(text).toContain("1,550.00 EGP");
    expect(text).toContain("net of 300.00 EGP in refunds and chargebacks, before fees");
    expect(text).not.toContain("net of 300.00 EGP refunds");
  });
});

describe("the two neighbours name the deduction their own figure leaves out", () => {
  it("says the trends total is net of refunds and before a recorded loss", () => {
    revenue = [{ id: "revenue", data: [{ x: "2026-12-01", y: 1650 }] }];
    const text = visibleText(renderToStaticMarkup(<RevenueChart />));

    expect(text).toContain("Total, net of refunds");
    // Its sum is netRevenueOf, which subtracts refunds and no chargeback loss.
    expect(text).toContain("before recorded chargeback losses");
    expect(text).toContain("1,650.00 EGP");
  });
});

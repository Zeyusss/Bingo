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
    orders: { count: jest.fn(), findMany: jest.fn(), aggregateRaw: jest.fn() },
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
  // The chart draws two bases now; this file's subject is the card, so the second series is
  // empty here rather than a second fixture to keep in step.
  useMoneyData: () => ({ data: [], isLoading: false, error: null, refetch: () => undefined }),
}));

import prisma from "@packages/libs/prisma";
import { fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";
import { MetricsOverview } from "../../apps/seller-ui/src/shared/components/dashboard/MetricsOverview";
import RevenueChart from "../../apps/seller-ui/src/shared/components/dashboard/RevenueChart";

// The wallet reading the card is given: one balance, so a case about another card
// is not also a case about whether the wallet answered.
const WALLET = { state: "read", availableMinor: 150000, releaseDelayDays: 7 } as const;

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
  return visibleText(renderToStaticMarkup(React.createElement(MetricsOverview, { wallet: WALLET })));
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
  // The shop scope's raw read: this shop's orders are all keyed as ObjectId, so the anomalous
  // set is empty. What a shop keyed both ways does is pinned in
  // seller-dashboard-both-shop-key-types.spec.ts.
  db.orders.aggregateRaw.mockResolvedValue([]);
  db.shopAnalytics.findUnique.mockResolvedValue({ totalVisitors: 0 });
});

describe("the earnings card names the figure it leads with, and the one it does not", () => {
  it("leads with the fee-deducted figure and names the fee-inclusive one as revenue", () => {
    // The three-order case from the row: 2,700.00 is what the shop took after refunds,
    // and 2,430.00 is what the seller is paid once the fee is taken. The card used to print
    // the first and call it the seller's total; it now leads with the second and names the
    // first as revenue, which is the figure the fee and the row totals are computed against.
    const text = render({ salesTotal: 2700, totalRevenue: 2700, earningsTotal: 2430, refundsTotal: 0 });

    expect(text).toContain("Your earnings");
    expect(text).toContain("2,430.00 EGP");
    expect(text).toContain("revenue before fees: 2,700.00 EGP");
    // The label that named the fee-inclusive figure as the seller's total is gone.
    expect(text).not.toContain("Total Revenue");
  });

  it("names the deduction and the fee together when something came back", () => {
    const text = render({ salesTotal: 2700, totalRevenue: 2300, earningsTotal: 2000, refundsTotal: 400 });

    expect(text).toContain("Sales 2,700.00 EGP");
    expect(text).toContain("before fees: 2,300.00 EGP of revenue");
    // The sentence names refunds over a refunds figure now (row 1366), and this fixture
    // carries no chargeback loss, so nothing else is named.
    expect(text).toContain("net of 400.00 EGP in refunds, before fees");
  });

  it("explains a figure below zero instead of printing it bare", () => {
    const text = render({ salesTotal: 300, totalRevenue: -100, earningsTotal: -50, refundsTotal: 400 });

    expect(text).toContain("below zero");
    expect(text).toContain("revenue before fees -100.00 EGP");
  });
});

describe("the earnings card states its period", () => {
  it("says all time, not only in a label a reader has to infer", () => {
    // The card is all time and the chart beside it is a window, so a bare figure invites a
    // reader to compare a month of bars with a lifetime number and call the gap a defect in
    // the bars. The period is stated in the description, which is what a reader scans second.
    const text = render({ salesTotal: 1850, totalRevenue: 1550, earningsTotal: 1400, refundsTotal: 300 });

    expect(text).toContain("Your earnings");
    expect(text).toContain("All time");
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
    // 200.00 went back to buyers; the other 100.00 is a decided chargeback loss and is its own
    // figure now (row 1366). The old 300.00 was gross minus revenue, which counted both as refunds.
    expect(result.refundsTotal).toBe(200);
    expect(result.lossesTotal).toBe(100);

    const text = render(result);

    // The card no longer says "net of 300.00 refunds" - it names revenue before fees and
    // says the fee and the recorded chargebacks were deducted from it, which is true of a
    // deduction that is 200.00 refunded and 100.00 taken by a bank.
    expect(text).toContain("before fees: 1,550.00 EGP of revenue");
    // The two causes are named apart with their own amounts: 200.00 refunded and 100.00 taken by
    // a bank, and the sentence says which is which rather than calling the whole deduction refunds.
    expect(text).toContain("net of 200.00 EGP in refunds and 100.00 EGP in chargeback losses, before fees");
    expect(text).not.toContain("net of 300.00 EGP refunds");
  });
});

describe("the two neighbours name the deduction their own figure leaves out", () => {
  it("states both chart bases, and names the loss on the one that carries it", () => {
    revenue = [{ id: "revenue", data: [{ x: "2026-12-01", y: 1650 }] }];
    const text = visibleText(renderToStaticMarkup(<RevenueChart />));

    // The whole caption, including the fee qualifier: the `before fees` assertions elsewhere
    // in this file render the card, not the chart, so they never reach this sentence - and a
    // caption that drops the qualifier stayed green until this line covered it.
    // Two series now, each with its own total and its own basis: sales by order date, net of
    // refunds; money moved by day, net of recorded chargeback losses. Only the second may say
    // "net of recorded chargeback losses", because only it is bucketed by the day it happened.
    expect(text).toContain("Sales, by order date, net of refunds");
    expect(text).toContain("Money moved, by day, net of recorded chargeback losses");
    // The label used to say "before recorded chargeback losses" over a sum that was
    // netRevenueOf; the bars now read reportedRevenueOf, so the label says what the
    // figure is rather than what it leaves out.
    expect(text).not.toContain("before recorded chargeback losses");
    expect(text).toContain("1,650.00 EGP");
  });
});

/**
 * @jest-environment jsdom
 */
// Row 553. The visitor card printed "Total: N visitors" from the distinct-visitor
// count, over four shares computed from located-visit sums - so a country row could
// be larger than the card's own total, and "total" claimed they added up. Zeyad's
// decision (2026-12-07 14:10): show both numbers, drop the word total, and make each
// share say what it is a share of. No new data.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
  },
}));

let payload: any = {};
jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useVisitorAnalytics: () => ({ data: payload, isLoading: false, error: null, refetch: () => undefined }),
}));

import prisma from "@packages/libs/prisma";
import { fetchShopVisitorAnalytics } from "../../apps/seller-service/src/utils/dashboardData";
import VisitorAnalytics from "../../apps/seller-ui/src/shared/components/dashboard/VisitorAnalytics";

const db = prisma as any;

const CARD = {
  totalVisitors: 3,
  visits: 10,
  cityVisits: 6,
  topCountry: {
    country: "Egypt",
    visitors: 7,
    states: null,
    cities: ["Cairo"],
    percentage: 70,
  },
  topState: { country: "Egypt", state: "Cairo", visitors: 6, cities: ["Cairo"], percentage: 100 },
  countries: [
    { country: "Egypt", visitors: 7, states: null, cities: ["Cairo"], percentage: 70 },
    { country: "Germany", visitors: 3, states: null, cities: ["Berlin"], percentage: 30 },
  ],
  locations: [
    { country: "Egypt", state: "Cairo", visitors: 6, cities: ["Cairo"], percentage: 100 },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop1" });
});

describe("the server reports both populations", () => {
  it("says how many visits the shares are shares of", async () => {
    db.shopAnalytics.findUnique.mockResolvedValue({
      totalVisitors: 3,
      countryStats: { Egypt: 7, Germany: 3 },
      cityStats: { Cairo: 6, Berlin: 2 },
      geoStats: { Egypt: { Cairo: 6 }, Germany: { Berlin: 2 } },
    });

    const result: any = await fetchShopVisitorAnalytics("seller-1");

    expect(result.totalVisitors).toBe(3);
    expect(result.visits).toBe(10);
    expect(result.cityVisits).toBe(8);
  });

  it("reports zero of each when the shop has no analytics row", async () => {
    db.shopAnalytics.findUnique.mockResolvedValue(null);

    const result: any = await fetchShopVisitorAnalytics("seller-1");

    expect(result.visits).toBe(0);
    expect(result.cityVisits).toBe(0);
  });
});

describe("the card shows both numbers and drops the word total", () => {
  it("prints the distinct visitors and the visits, side by side", () => {
    payload = CARD;
    const html = renderToStaticMarkup(React.createElement(VisitorAnalytics));

    expect(html).toContain("Unique visitors: 3");
    expect(html).toContain("Visits: 10");
    expect(html).not.toContain("Total:");
    // A country row (7) larger than the visitor count (3) is not an error: the two
    // numbers count different things, and the card says so.
    expect(html).toContain("of visits");
    expect(html).toContain("of city visits");
    expect(html).not.toContain("of total");
  });

  it("falls back to the rows on screen when an older server sends no visit count", () => {
    payload = { ...CARD, visits: undefined, cityVisits: undefined };
    const html = renderToStaticMarkup(React.createElement(VisitorAnalytics));

    // 7 + 3 countries, and the one city row.
    expect(html).toContain("Visits: 10");
  });
});

// The seller dashboard metric strip.
//
// It handed MetricCard a `trend` of a made-up percentage under a made-up period
// label ("12.5% vs last month", "-2.1% vs yesterday"). Nothing in useSystemStats
// carries a previous period, so none of those numbers was measured. This renders
// the real strip with distinctive values from the mocked hook and asserts that
// the percentages on the cards are the hook's own.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const STATS = {
  totalProducts: 4242,
  activeListings: 1717,
  ordersToday: 313,
  totalRevenue: 98765,
  conversionRate: 7,
  averageRating: 4.6,
};

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useSystemStats: () => ({
    data: {
      totalProducts: 4242,
      activeListings: 1717,
      ordersToday: 313,
      totalRevenue: 98765,
      conversionRate: 7,
      averageRating: 4.6,
    },
    isLoading: false,
    error: null,
    refetch: () => undefined,
  }),
}));

import { MetricsOverview } from "../../apps/seller-ui/src/shared/components/dashboard/MetricsOverview";

// The wallet reading the card is given: one balance, so a case about another card
// is not also a case about whether the wallet answered.
const WALLET = { state: "read", availableMinor: 150000, releaseDelayDays: 7 } as const;

// Every percentage that used to be printed as a trend, in the order the file
// listed them.
const FABRICATED_TRENDS = [12.5, 8.2, -2.1, 15.3, 2.1, 0.2];

// Every text node that ends in a percent sign: the values the card shows, and
// nothing else. A delta badge would be one of these too.
const percentTexts = (html: string) =>
  Array.from(html.matchAll(/>([^<>]*%)</g)).map((match) => match[1].trim());

describe("seller metric strip", () => {
  const html = renderToStaticMarkup(React.createElement(MetricsOverview, { wallet: WALLET }));

  it("prints the values the hook returned", () => {
    expect(html).toContain(STATS.totalProducts.toLocaleString());
    expect(html).toContain(STATS.activeListings.toLocaleString());
    expect(html).toContain(STATS.ordersToday.toLocaleString());
    expect(html).toContain("4.6★");
  });

  it("prints no comparison it did not measure", () => {
    expect(html).not.toMatch(/vs last (month|week|yesterday|hour)/i);
    for (const value of FABRICATED_TRENDS) {
      expect(html).not.toContain(`${value}%`);
    }
    // The only percentage on the strip is the conversion rate from the hook.
    expect(percentTexts(html)).toEqual([`${STATS.conversionRate}%`]);
  });
});

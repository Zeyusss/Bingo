// The admin dashboard metric strip.
//
// It carried six invented deltas ("+12.5% vs last month", "-5.3% vs last hour")
// and a "Health Score" of 98.5% with no formula behind it: nothing in
// useSystemStats holds a previous period or a health figure. This renders the
// real strip with distinctive values from the mocked hook and asserts that what
// appears on the cards is what the hook returned.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const STATS = {
  totalUsers: 5555,
  activeSellers: 111,
  ordersToday: 313,
  databaseReachable: true,
  databaseLatencyMs: 250,
  checkedAt: "2026-12-06T11:00:00.000Z",
};

jest.mock("apps/admin-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useSystemStats: () => ({
    data: {
      totalUsers: 5555,
      activeSellers: 111,
      ordersToday: 313,
      databaseReachable: true,
      databaseLatencyMs: 250,
      checkedAt: "2026-12-06T11:00:00.000Z",
    },
    isLoading: false,
    error: null,
    refetch: () => undefined,
  }),
}));

import { MetricsOverview } from "../../apps/admin-ui/src/app/dashboard/components/MetricsOverview";

// Every percentage that used to be printed as a trend, in the order the file
// listed them.
const FABRICATED_TRENDS = [12.5, 8.2, -2.1, 0.1, -5.3, 1.2];

// Every text node that ends in a percent sign: a value the card shows, or a
// delta badge. The strip should have none of the second kind.
const percentTexts = (html: string) =>
  Array.from(html.matchAll(/>([^<>]*%)</g)).map((match) => match[1].trim());

describe("admin metric strip", () => {
  const html = renderToStaticMarkup(React.createElement(MetricsOverview));

  it("prints the values the hook returned", () => {
    expect(html).toContain(STATS.totalUsers.toLocaleString());
    expect(html).toContain(STATS.activeSellers.toLocaleString());
    expect(html).toContain(STATS.ordersToday.toLocaleString());
    expect(html).toContain(`${STATS.databaseLatencyMs}ms`);
  });

  it("drops the health score that had no formula", () => {
    expect(html).not.toContain("Health Score");
    expect(html).not.toContain("98.5");
    // Four cards, four columns from lg: two rows of two at sm, one row at lg,
    // and no remainder at any width.
    expect(html).toContain("lg:grid-cols-4");
    expect(html).not.toContain("sm:col-span-2");
  });

  it("prints no comparison it did not measure", () => {
    expect(html).not.toMatch(/vs last (month|week|yesterday|hour)/i);
    for (const value of FABRICATED_TRENDS) {
      expect(html).not.toContain(`${value}%`);
    }
    // The two database cards report reachability and a round trip, not rates,
    // so no percentage belongs on this strip at all.
    expect(percentTexts(html)).toEqual([]);
  });
});

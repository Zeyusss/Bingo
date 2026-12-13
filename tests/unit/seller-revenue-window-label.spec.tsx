// The seller dashboard's revenue card.
//
// It read "Last 6 months • Total: …" over a series the hook fetches for 30 days
// (useRevenueData defaults to "30d") from an endpoint that only answers 7d, 30d
// and 90d (getShopRevenue). The card named a window nobody fetched. This pins
// the label to the window that was actually requested, so a change to the period
// moves the sentence with it.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const requestedPeriods: Array<string | undefined> = [];

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useRevenueData: (period?: string) => {
    requestedPeriods.push(period);
    return {
      data: [
        {
          id: "revenue",
          data: [
            { x: "Nov 07", y: 1200 },
            { x: "Nov 08", y: 900 },
          ],
        },
      ],
      isLoading: false,
      error: null,
    };
  },
  // The chart draws two bases on two hooks; this case is about the revenue window label, so
  // the money series is present and empty rather than absent - a hook the component calls and the
  // mock does not provide is a crash, not a case.
  useMoneyData: () => ({ data: [], isLoading: false, error: null }),
}));

// nivo measures the DOM; the props are what this test reads.
jest.mock("@nivo/line", () => ({
  ResponsiveLine: (props: any) =>
    React.createElement("div", {
      "data-chart": "revenue",
      "data-bottom-legend": props.axisBottom?.legend,
    }),
}));

import RevenueChart from "../../apps/seller-ui/src/shared/components/dashboard/RevenueChart";

const WINDOW_LABELS: Record<string, string> = {
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
};

it("names the window it fetched, not a longer one", () => {
  requestedPeriods.length = 0;
  const html = renderToStaticMarkup(React.createElement(RevenueChart));

  const period = requestedPeriods[0];
  expect(["7d", "30d", "90d"]).toContain(period);

  // The sentence on the card is the window that was asked for.
  expect(html).toContain(WINDOW_LABELS[period as string]);
  // Six months is not a period this endpoint serves.
  expect(html).not.toMatch(/6 months|six months/i);
  // The x axis is one point per day, so its legend is days.
  expect(html).toContain('data-bottom-legend="Day"');
});

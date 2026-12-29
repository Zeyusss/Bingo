/**
 * @jest-environment jsdom
 */
// Three money figures that printed a zero nobody sent.
//
// Each of these read `something || 0` or `something ?? 0` on a money field and then formatted it,
// so a response without the field, a paused read, or a state before the read answered all rendered
// as "0.00 EGP" - a statement about the shop where the truth was a statement about the request.
// The sweep that found them is why this file exists; the three cases below are the three screens.
import React from "react";
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";

const statsHook = jest.fn();
jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useSystemStats: () => statsHook(),
}));

const useQueryMock = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  __esModule: true,
  useQuery: (options: any) => useQueryMock(options),
}));

import { formatEgp } from "@packages/utils/currency";
import { MetricsOverview } from "../../apps/seller-ui/src/shared/components/dashboard/MetricsOverview";
import { METRIC_TITLES } from "../../apps/seller-ui/src/shared/components/dashboard/metricTitles";
import AbandonmentFunnel from "../../apps/admin-ui/src/app/dashboard/abandoned-carts/AbandonmentFunnel";
import AbandonedCartsPage from "../../apps/admin-ui/src/app/dashboard/abandoned-carts/page";

const MISSING = "\u2014";

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

const shopStats = (over: Record<string, unknown> = {}) => ({
  totalProducts: 4,
  activeListings: 3,
  ordersToday: 2,
  earningsTotal: 243000,
  salesTotal: 270000,
  totalRevenue: 270000,
  refundsTotal: 0,
  lossesDeductedTotal: 0,
  unpricedCount: 0,
  ...over,
});

// Property: a seller's headline figure is a number the read sent, or it is not a figure at all.
// Drives, one each: `stats?.earningsTotal || 0` back in place reds the first arm; a guard that only
// covers an absent field (and not a read that is not loading and has no data) reds the second.
it("prints no earnings figure when the read sent none, on an absent field or a paused read", async () => {
  // A response that arrived without the field.
  statsHook.mockReturnValue({ data: shopStats({ earningsTotal: undefined }), isLoading: false, error: null });
  render(React.createElement(MetricsOverview, { wallet: { state: "reading" } as any }));
  // The card itself, not the page: MetricCard splits a value into figure and unit, so "0.00 EGP"
  // is never one node and a query for it would pass while the card printed a zero.
  const absentCard = screen.getByTestId("earnings-card");
  // The card is found by its handle, not by the words on it: the label is copy, and a case that
  // anchored on it red while the card was right. The one thing asserted about the label is that it
  // is the title this card's own entry carries, imported from the component - a copy edit moves both
  // sides and does not red, while a card wired to the wrong entry still does.
  expect(within(absentCard).getByText(METRIC_TITLES.earnings)).toBeTruthy();
  expect(within(absentCard).getByText(MISSING)).toBeTruthy();
  // The figure node of a zeroed card would be exactly "0.00"; the description's "270,000.00" is a
  // different node, which is why this asks for the figure rather than for a substring.
  expect(within(absentCard as HTMLElement).queryByText("0.00")).toBeNull();
  cleanup();

  // A paused read: useSystemStats is a plain useQuery, so while the connection is down it reports
  // isLoading false with no data at all. That is the arm a guard written only for an absent field
  // would miss.
  statsHook.mockReturnValue({ data: undefined, isLoading: false, error: null });
  render(React.createElement(MetricsOverview, { wallet: { state: "reading" } as any }));
  const pausedCard = screen.getByTestId("earnings-card");
  expect(within(pausedCard).getByText(MISSING)).toBeTruthy();
  expect(within(pausedCard).queryByText("0.00")).toBeNull();
  cleanup();

  // And a figure that did arrive is printed as it was sent.
  statsHook.mockReturnValue({ data: shopStats(), isLoading: false, error: null });
  render(React.createElement(MetricsOverview, { wallet: { state: "read", availableMinor: 1000 } as any }));
  // The card splits a value into figure and unit to style them, so the figure is its own node -
  // and it is the figure this card prints, read inside the handle rather than anywhere on the page.
  const sentCard = screen.getByTestId("earnings-card");
  expect(within(sentCard).getByText(formatEgp(243000).split(" ")[0])).toBeTruthy();
  expect(within(sentCard).getAllByText("EGP").length).toBeGreaterThan(0);
});

const funnelBody = (revenue: Record<string, unknown> | undefined) => ({
  success: true,
  period: "30d",
  funnel: {
    totalCheckoutsStarted: 40,
    totalCompleted: 10,
    totalAbandoned: 30,
    totalAwaitingPayment: 5,
    conversionRate: 25,
    abandonmentRate: 75,
  },
  recovery: { emailsSent: 12, pendingRecovery: 3 },
  last7Days: { conversionRate: 20, completed: 4, abandoned: 12 },
  topAbandonedProducts: [],
  ...(revenue === undefined ? {} : { revenue }),
});

// Property: the revenue the recovered carts did and did not bring in is either the figure the body
// carried or a dash - never a zero the body did not send.
// Drive: `earned: data.revenue?.earned ?? 0` back in place reds the first arm.
it("prints a dash instead of a zero for revenue the funnel body did not carry", async () => {
  useQueryMock.mockReturnValue({ data: funnelBody(undefined), isLoading: false, error: null, refetch: jest.fn() });
  render(React.createElement(AbandonmentFunnel));
  expect(screen.getByText(/Order Funnel Analytics/)).toBeTruthy();
  expect(screen.queryByText(formatEgp(0))).toBeNull();
  expect(screen.getAllByText(MISSING).length).toBe(2);
  cleanup();

  useQueryMock.mockReturnValue({
    data: funnelBody({ earned: 125000, lost: 400000 }),
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  });
  render(React.createElement(AbandonmentFunnel));
  expect(screen.getByText(formatEgp(125000))).toBeTruthy();
  expect(screen.getByText(formatEgp(400000))).toBeTruthy();
});

// Property: the value of the abandoned carts is the figure the stats read sent, and nothing before
// it answers.
// Drives, one each: `totalValue: 0` back in the initial state reds the first arm (the page prints
// 0.00 EGP before any read); `|| 0` on the response reds the second.
it("prints no total value before the stats read answers, or when it answers without one", async () => {
  const never = new Promise(() => {});
  const realFetch = global.fetch;
  global.fetch = jest.fn(() => never) as any;
  render(React.createElement(AbandonedCartsPage));
  // The card is on screen, so the absence below is about the figure and not about the card.
  expect(screen.getByText("Total Value")).toBeTruthy();
  expect(screen.queryByText(formatEgp(0))).toBeNull();
  cleanup();

  global.fetch = jest.fn((url: any) =>
    Promise.resolve({
      json: () =>
        Promise.resolve(
          String(url).includes("/stats")
            ? { success: true, data: { totalCarts: 3, emailsSent: 5, recoveryRate: "12%" } }
            : { success: true, carts: [], totalPages: 1, currentPage: 1, totalItems: 0 },
        ),
    }),
  ) as any;
  render(React.createElement(AbandonedCartsPage));
  await waitFor(() => expect(screen.getByText("Total Value")).toBeTruthy());
  expect(screen.queryByText(formatEgp(0))).toBeNull();
  expect(screen.getByText(MISSING)).toBeTruthy();
  cleanup();

  // And a figure that arrived is printed.
  global.fetch = jest.fn((url: any) =>
    Promise.resolve({
      json: () =>
        Promise.resolve(
          String(url).includes("/stats")
            ? { success: true, data: { totalCarts: 3, totalValue: 480000, emailsSent: 5, recoveryRate: "12%" } }
            : { success: true, carts: [], totalPages: 1, currentPage: 1, totalItems: 0 },
        ),
    }),
  ) as any;
  render(React.createElement(AbandonedCartsPage));
  expect(await screen.findByText(formatEgp(480000))).toBeTruthy();
  global.fetch = realFetch;
});

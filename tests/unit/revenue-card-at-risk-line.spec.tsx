/**
 * @jest-environment jsdom
 */
// Row 840, the card half: what a person actually sees on the dashboard's Total
// Revenue tile. The figures come from the server, so this renders the card with
// the numbers the new rule produces and reads the text off the page.
const state: { current: any } = { current: null };

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useSystemStats: () => state.current,
}));

import { render, cleanup } from "@testing-library/react";
import { MetricsOverview } from "../../apps/seller-ui/src/shared/components/dashboard/MetricsOverview";

const text = () => document.body.textContent ?? "";

const stats = (over: Record<string, any> = {}) => ({
  data: {
    totalProducts: 3,
    activeListings: 2,
    ordersToday: 1,
    totalRevenue: 100,
    refundsTotal: 0,
    atRiskTotal: 0,
    conversionRate: 10,
    averageRating: 4.5,
    shopHiddenReason: null,
    ...over,
  },
  isLoading: false,
  error: null,
  refetch: jest.fn(),
});

beforeEach(() => cleanup());

it("says nothing about risk when no chargeback is open", () => {
  state.current = stats();

  render(<MetricsOverview />);

  expect(text()).toContain("Total Revenue");
  expect(text()).toContain("100.00 EGP");
  // The label moved with row 1820: this figure still carries the platform fee, so
  // it is not earnings. The case's own subject is unchanged - no at-risk line.
  expect(text()).toContain("All time, after refunds, before fees");
  expect(text()).not.toContain("at risk");
});

it("names the money in open chargebacks beside the revenue, not inside it", () => {
  // 100 of revenue with 100 at risk: the revenue figure does not move, and the
  // line under it says what the bank may still take.
  state.current = stats({ totalRevenue: 100, atRiskTotal: 100 });

  render(<MetricsOverview />);

  expect(text()).toContain("100.00 EGP");
  expect(text()).toContain("100.00 EGP at risk in open chargebacks");
});

it("says why a negative revenue is negative", () => {
  // 120 refunded on 100 of orders: the net figure is below zero, and the grey
  // line names what was refunded and what it came out of rather than reading as
  // an ordinary deduction.
  state.current = stats({ totalRevenue: -20, refundsTotal: 120 });

  render(<MetricsOverview />);

  expect(text()).toContain("-20.00 EGP");
  expect(text()).toContain("refunds and chargebacks 120.00 EGP on 100.00 EGP of orders");
  expect(text()).not.toContain("net of 120.00 EGP refunds");
});

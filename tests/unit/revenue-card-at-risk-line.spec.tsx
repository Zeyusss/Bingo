/**
 * @jest-environment jsdom
 */
// Row 840, the card half: what a person actually sees on the dashboard's Total
// Revenue tile. The figures come from the server, so this renders the card with
// the numbers the new rule produces and reads the text off the page.
// The wallet reading the card is given: one balance, so a case about another card
// is not also a case about whether the wallet answered.
const WALLET = { state: "read", availableMinor: 150000, releaseDelayDays: 7 } as const;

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

  render(<MetricsOverview wallet={WALLET} />);

  // The card leads with earnings now (row 1820's other half), and the case's own subject is
  // unchanged: with nothing open there is no at-risk line under it.
  expect(text()).toContain("Your earnings");
  expect(text()).toContain("100.00 EGP");
  expect(text()).toContain("All time");
  expect(text()).not.toContain("at risk");
});

it("names the money in open chargebacks beside the revenue, not inside it", () => {
  // 100 of revenue with 100 at risk: the revenue figure does not move, and the
  // line under it says what the bank may still take.
  state.current = stats({ totalRevenue: 100, earningsTotal: 100, atRiskTotal: 100 });

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("100.00 EGP");
  expect(text()).toContain("100.00 EGP at risk in open chargebacks");
});

it("says why a negative earnings figure is negative", () => {
  // 120 refunded on 100 of orders: the figure is below zero, and the grey line says so and
  // still names the revenue it came out of, rather than reading as an ordinary deduction.
  state.current = stats({ totalRevenue: -20, earningsTotal: -20, refundsTotal: 120 });

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("-20.00 EGP");
  expect(text()).toContain("below zero");
  expect(text()).toContain("revenue before fees -20.00 EGP");
});

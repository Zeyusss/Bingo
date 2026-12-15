/**
 * @jest-environment jsdom
 */
// The card half of the destination-charge loss: what the seller actually reads.
//
// The revenue figure already subtracts the loss, so the number is right. What was missing
// was any sentence saying where that money went: on a destination charge the seller's own
// connected account was paid at capture, the bank took the loss there, and no ledger row
// debits a balance that never held it. Without the line, the seller sees a revenue lower
// than a balance that never moved and has no way to tell which of the two is wrong.
//
// It has to be conditional. A line every seller sees about a thing that never happened to
// them is how a real warning becomes wallpaper, so the case asserts the absence as well as
// the sentence.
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
    totalRevenue: 400,
    earningsTotal: 400,
    refundsTotal: 100,
    atRiskTotal: 0,
    connectedAccountLossTotal: 0,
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

it("says nothing about a connected account when no loss was taken from one", () => {
  state.current = stats();

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("Your earnings");
  expect(text()).toContain("400.00 EGP");
  expect(text()).not.toContain("connected account");
});

it("says where the loss went when it came out of the seller's own account", () => {
  state.current = stats({ connectedAccountLossTotal: 100 });

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("400.00 EGP");
  expect(text()).toContain(
    "100.00 EGP of this came out of your connected account, so it does not appear in your balance here",
  );
});

it("shows the at-risk line and the connected-account line as two statements", () => {
  // Both are true of this shop, and neither may be folded into the other: one is money the
  // bank may still take, the other is money it already took somewhere else.
  state.current = stats({ atRiskTotal: 50, connectedAccountLossTotal: 100 });

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("50.00 EGP at risk in open chargebacks");
  expect(text()).toContain("100.00 EGP of this came out of your connected account");
});

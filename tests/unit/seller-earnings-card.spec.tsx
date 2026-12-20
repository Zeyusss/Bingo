/**
 * @jest-environment jsdom
 */
// What the dashboard card says, now that it leads with earnings.
//
// The card read "Total Revenue (all time)" over a figure inclusive of the platform fee, so
// the largest number on the seller's dashboard was money the platform had already kept (row
// 1820). It leads with earnings now, and revenue keeps a supporting row with its own name -
// a label change alone would have moved the same wrong number under a better word.
//
// The two conditional lines are the part a label cannot carry: the rows with no earning to
// compute are counted rather than summed as zero, and a loss larger than its own order's
// value is reported as not deducted, because a total whose deduction is smaller than the
// losses recorded is otherwise a number nobody can explain.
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
    salesTotal: 1700,
    totalRevenue: 1600,
    refundsTotal: 0,
    earningsTotal: 1000,
    lossesDeductedTotal: 100,
    lossesExceedingEarningTotal: 0,
    unpricedCount: 0,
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

it("leads with earnings and keeps revenue as a named supporting row", () => {
  state.current = stats();

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("Your earnings");
  expect(text()).toContain("1,000.00 EGP");
  // The gross figures are still on the card, with the names that say which side of the fee
  // they are on - a label change alone would have moved the wrong number under a better word.
  expect(text()).toContain("Sales 1,700.00 EGP");
  expect(text()).toContain("revenue before fees: 1,600.00 EGP");
  expect(text()).not.toContain("Total Revenue");
});

it("says how many orders the figure leaves out, rather than summing them as zero", () => {
  state.current = stats({ unpricedCount: 2 });

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("2 orders are not in this figure: no fee was recorded, so no earning could be worked out");
});

it("says when a recorded loss was larger than its own order's value", () => {
  state.current = stats({ earningsTotal: 0, lossesDeductedTotal: 450, lossesExceedingEarningTotal: 450 });

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("450.00 EGP of recorded losses found nothing left to absorb on its own order and is not deducted here");
});

it("says nothing about either when neither is true of this shop", () => {
  state.current = stats();

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).not.toContain("not in this figure");
  expect(text()).not.toContain("larger than its order's value");
});

it("says the figure is below zero when refunds and losses came out of more than the shop earned", () => {
  state.current = stats({ earningsTotal: -50, refundsTotal: 400 });

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("below zero");
  // The sentence names refunds over a refunds figure now (row 1366); the chargeback deduction
  // is named by its own row on this card, which the case below asserts.
  expect(text()).toContain("400.00 EGP in refunds came out of more than this shop earned here");
});

it("names no refunds on a figure that is below zero without any", () => {
  // A fee larger than what the shop kept takes the figure under zero with nothing refunded,
  // so the sentence must not put a 0.00 EGP refund behind it.
  state.current = stats({ earningsTotal: -50, refundsTotal: 0 });

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("below zero");
  expect(text()).not.toContain("refunds and chargebacks of 0.00 EGP");
});

it("names a chargeback loss on a shop that refunded nothing", () => {
  // Row 1366, the gap the reviewer found in the same pass: the description was gated on
  // `refundsTotal`, so a shop whose only deduction is a decided chargeback loss - refunds 0,
  // losses above zero - fell to the generic sentence and never named the loss at all. That is
  // the split failing for exactly the seller the split is for.
  state.current = stats({ refundsTotal: 0, lossesTotal: 100 });

  render(<MetricsOverview wallet={WALLET} />);

  expect(text()).toContain("100.00 EGP in chargeback losses");
  expect(text()).not.toContain("0.00 EGP in refunds");
});

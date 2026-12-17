/**
 * @jest-environment jsdom
 */
// The dashboard's "Your earnings" card headlines the figure a chargeback deduction lowered, and it
// explained that figure with the platform fee alone. The payments page has carried "Chargebacks
// deducted: <figure>" since row 407; this card did not, so a seller reading the headline had no way
// to see that part of the gap was a loss rather than the fee.
//
// Driven at origin/master 2fa5da25 with a stubbed shop-stats payload: with lossesDeductedTotal 5000
// and lossesExceedingEarningTotal 0 the card printed the earnings, the sales and revenue line, and
// nothing about the 5,000; with the unabsorbed figure set instead, the amber sentence printed. The
// frames are stub-driven - no real chargeback was driven - which is why these cases assert on the
// payload field rather than on a picture.
import React from "react";
import { render, cleanup } from "@testing-library/react";

const stats: { current: any } = { current: {} };
jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useSystemStats: () => ({ data: stats.current, isLoading: false, error: null, refetch: jest.fn() }),
}));

import { MetricsOverview } from "../../apps/seller-ui/src/shared/components/dashboard/MetricsOverview";

const shop = (over: Record<string, unknown>) => ({
  earningsTotal: 243000,
  salesTotal: 300000,
  totalRevenue: 270000,
  platformFeeTotal: 27000,
  lossesDeductedTotal: 0,
  lossesExceedingEarningTotal: 0,
  unpricedCount: 0,
  refundsTotal: 0,
  atRiskTotal: 0,
  connectedAccountLossTotal: 0,
  ...over,
});

const renderCard = () => {
  render(React.createElement(MetricsOverview, { wallet: { state: "read" as const, availableMinor: 1250000 } }));
  return document.body.textContent?.replace(/\s+/g, " ") ?? "";
};

afterEach(cleanup);

it("names the chargebacks the headline deducted, in the payments page's words", () => {
  stats.current = shop({ lossesDeductedTotal: 5000 });
  const text = renderCard();
  // The figure the deduction took, named. Without the note the card prints the earnings and the fee
  // and stops, which is the state the row was written from.
  expect(text).toContain("Chargebacks deducted: 5,000.00 EGP");
});

it("prints no deducted line when nothing was deducted", () => {
  stats.current = shop({ lossesDeductedTotal: 0 });
  const text = renderCard();
  // Gated the way the payments page gates it: a "0.00 deducted" line would be a warning about a
  // thing that never happened, on every shop that never had a chargeback.
  expect(text).not.toContain("Chargebacks deducted");
});

it("does not describe the platform fee as the only thing that came off", () => {
  stats.current = shop({ lossesDeductedTotal: 5000 });
  const text = renderCard();
  // The sentence the row is really about: "the platform fee comes off that" was true of the fee and
  // false as an account of the deduction, which also took the chargebacks.
  expect(text).not.toContain("the platform fee comes off that.");
  expect(text).toContain("the platform fee and any recorded chargebacks come off that");
});

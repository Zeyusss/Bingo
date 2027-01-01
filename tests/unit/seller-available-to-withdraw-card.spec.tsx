/**
 * @jest-environment jsdom
 */
// The dashboard's money card: what a seller can withdraw, beside what they earned.
//
// "Your earnings" is a sum over paid orders, and the wallet credits an order only when it is
// delivered, then releases it after the shop's delay. So a shop that had earned 2,700.00 and could
// withdraw nothing read 2,700.00 as the first money number on its home screen, with no withdrawable
// figure anywhere on the page. Both figures are on the dashboard now, each named, and the
// withdrawable one is the wallet's own answer - read from the same module the payments and
// withdrawals pages read, so the three screens cannot name different balances.
const state: { current: any } = { current: null };

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useSystemStats: () => state.current,
}));

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MetricsOverview } from "../../apps/seller-ui/src/shared/components/dashboard/MetricsOverview";

const stats = (over: Record<string, any> = {}) => ({
  data: {
    totalProducts: 3,
    activeListings: 2,
    ordersToday: 1,
    salesTotal: 2700,
    totalRevenue: 2700,
    refundsTotal: 0,
    earningsTotal: 2700,
    lossesDeductedTotal: 0,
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

// The rendered markup, read as the words on the page: the figure and its unit are two spans, so
// the string "1,500.00 EGP" exists on screen and not in the HTML.
const visibleText = (markup: string): string =>
  markup
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();

const html = (wallet: any) =>
  visibleText(renderToStaticMarkup(React.createElement(MetricsOverview, { wallet })));

// The card's own text, cut out of the page so an assertion about the balance cannot be satisfied
// by a figure another card printed.
const walletCard = (text: string) =>
  text.slice(text.indexOf("Available to withdraw"), text.indexOf("Conversion Rate"));

it("prints the withdrawable balance and the earnings, each named, and says which is which", () => {
  state.current = stats();

  const text = html({ state: "read", availableMinor: 150000, releaseDelayDays: 7 });

  expect(text).toContain("Your earnings");
  expect(text).toContain("Available to withdraw");
  expect(text).toContain("1,500.00 EGP");
  // The rule that makes the two numbers different, in the card rather than in a tooltip.
  expect(text).toContain("Money is released as soon as the buyer confirms receipt, or 7 days after the sale if they do not.");
  expect(text).toContain("Your earnings above count paid orders that may not be released yet");
});

it("shows both figures when the shop has earned and can withdraw nothing", () => {
  // The defect in one screen: the earnings figure was the only money number, and it is not money
  // the seller can touch. A card that printed the earnings figure as the balance, or fell back to
  // it when the wallet held nothing, would pass a case where both happen to be equal.
  state.current = stats({ earningsTotal: 2700 });

  const text = html({ state: "read", availableMinor: 0, releaseDelayDays: 7 });

  expect(text).toContain("Your earnings");
  expect(text).toContain("2,700.00 EGP");
  expect(text).toContain("Available to withdraw");
  expect(walletCard(text)).toContain("0.00 EGP");
});

it("names the shop's own hold rather than the platform default", () => {
  // The hold is per shop (sellers.releaseDelayDays) and the ledger honours it, so a card printing
  // the platform default describes a term this shop may not have. Three days is the value the
  // wallet payload carried; seven is the default the card used to print over it.
  state.current = stats();

  const text = html({ state: "read", availableMinor: 150000, releaseDelayDays: 3 });

  expect(walletCard(text)).toContain("Your wallet's balance, available now.".replace("'", "&#x27;"));
  expect(walletCard(text)).toContain("Money is released as soon as the buyer confirms receipt, or 3 days after the sale if they do not.");
  expect(walletCard(text)).not.toContain("Money is released as soon as the buyer confirms receipt, or 7 days after the sale if they do not.");
});

it("says a shop that releases on delivery releases on delivery", () => {
  // "released 0 days after delivery" is not a sentence, and it is the one a shop with no hold is
  // most likely to be shown.
  state.current = stats();

  const text = html({ state: "read", availableMinor: 150000, releaseDelayDays: 0 });

  expect(walletCard(text)).toContain("Money is released as soon as the buyer confirms receipt, or with no wait after the sale if they do not.");
  expect(walletCard(text)).not.toContain("0 days");
});

it("says a one-day hold as a day, not as '1 days'", () => {
  state.current = stats();

  const text = html({ state: "read", availableMinor: 150000, releaseDelayDays: 1 });

  expect(walletCard(text)).toContain("Money is released as soon as the buyer confirms receipt, or a day after the sale if they do not.");
  expect(walletCard(text)).not.toContain("1 days");
});

it("names no hold when the reading carried none", () => {
  // A payload without the term is a reading of the balance and nothing else. Falling back to the
  // default here would put a term on screen that this shop's ledger may not use.
  state.current = stats();

  const text = html({ state: "read", availableMinor: 150000 });

  expect(walletCard(text)).toContain("1,500.00 EGP");
  expect(walletCard(text)).toContain("available now.");
  expect(walletCard(text)).toContain("Your earnings above count paid orders");
  expect(walletCard(text)).not.toMatch(/Money is released/);
});

it("names no balance when the wallet could not be read", () => {
  // A failed read is a fact about the request, not about the shop: printing 0.00 there tells a
  // seller their balance is empty (row 1842's rule on the revenue card, applied to this one).
  state.current = stats();

  const text = html({ state: "unreadable" });

  expect(text).toContain("Available to withdraw");
  expect(walletCard(text)).toContain("could not be read just now");
  expect(walletCard(text)).not.toMatch(/\d+\.\d{2} EGP/);
});

it("names no balance while the wallet is still being read", () => {
  state.current = stats();

  const text = html({ state: "reading" });

  expect(walletCard(text)).toContain("Reading your wallet");
  expect(walletCard(text)).not.toMatch(/\d+\.\d{2} EGP/);
});

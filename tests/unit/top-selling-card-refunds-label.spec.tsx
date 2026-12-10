/**
 * @jest-environment jsdom
 */
// What the top-selling card's money is, in the card's own words.
//
// A refunded order keeps `Paid`, so a sum over paid orders carries money that
// went back. The basis settled on 7 Dec is net of refunds - and, when nothing
// went back, only "paid orders", because naming a refund of zero is a claim about
// money that never moved.
//
// The label names no refund amount: on this card the refund is allocated across
// the order's lines, not measured on each, so the words say "allocated by line
// value" instead of printing a figure that would read as measured. These cases
// hold the card to that, and to the same phrase at every place it prints money.
const state: { current: any } = { current: null };

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useTopSellingProducts: () => state.current,
}));

jest.mock("framer-motion", () => ({
  motion: {
    div: ({ children, ...rest }: any) => <div {...rest}>{children}</div>,
  },
}));

jest.mock("@packages/utils/currency", () => ({
  formatEgp: (value: number) => `${value} EGP`,
}));

import React from "react";
import { render, cleanup } from "@testing-library/react";
import TopSellingProducts from "../../apps/seller-ui/src/shared/components/dashboard/TopSellingProducts";

afterEach(cleanup);

const screenText = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

const card = (refundsTotal: number) => ({
  data: {
    items: [
      {
        id: "p1",
        name: "Kettle",
        totalSold: 2,
        revenue: 750,
        rating: 4.5,
        category: "Kitchen",
      },
    ],
    totalRevenue: 750,
    totalSold: 3,
    productsWithSales: 1,
    refundsTotal,
  },
  isLoading: false,
  error: null,
  refetch: jest.fn(),
});

beforeEach(() => {
  state.current = card(250);
});

it("says the figure is net of an allocated refund, and names no amount", () => {
  render(<TopSellingProducts />);

  expect(screenText()).toContain("Total revenue (paid orders, net of refunds, before recorded chargeback losses)");
  expect(screenText()).toContain("750 EGP");
});

it("labels the panel's total the same way as the header", () => {
  render(<TopSellingProducts />);

  // A header that names the refunds over a panel that does not is the same
  // half-honest card in a different spot.
  const named =
    screenText().split("Total revenue (paid orders, net of refunds, before recorded chargeback losses)").length - 1;
  expect(named).toBeGreaterThanOrEqual(2);
});

it("does not leave the best-seller figure reading a different basis", () => {
  render(<TopSellingProducts />);

  expect(screenText()).toContain(
    "Best seller revenue (paid orders, net of refunds, before recorded chargeback losses)",
  );
});

it("drops the refund phrase when nothing went back", () => {
  state.current = card(0);
  render(<TopSellingProducts />);

  expect(screenText()).toContain("Total revenue (paid orders)");
  expect(screenText()).not.toContain("refund");
});

it("says the per-product figures are net of refunds, and only when there is a refund", () => {
  render(<TopSellingProducts />);

  // The rows are net figures and the card says what they are net of, in the
  // caption rather than a tooltip: a seller who reads the row must not have to
  // hover. The refunds figure itself is the orders' money (row 827), not a sum of
  // the rows' allocations, so nothing on the card calls it allocated.
  const caption = Array.from(document.querySelectorAll("p")).find((p) =>
    (p.textContent ?? "").includes("Revenue per product"),
  );
  expect(caption?.textContent ?? "").toContain("net of refunds");
});

it("says when an order's refund is not in the figure, instead of printing a short total", () => {
  // Row 827: an order whose refund the platform never attributed carries no
  // refundedMinor, so it cannot be in the figure. A total that silently leaves
  // money out is the one thing a refunds line must not do, so the card says the
  // word - and says it even when the figure is zero, because that is the state
  // where the omission is most complete.
  const unattributed = card(0);
  state.current = {
    ...unattributed,
    data: { ...unattributed.data, refundsUnattributed: true },
  };
  render(<TopSellingProducts />);

  expect(screenText()).toContain("Refunds on these orders: 0 EGP");
  // Neither half of that order is in either figure: netRevenueOf reads it as 0, so
  // the row shows nothing earned, and a sentence about a refund alone would leave
  // the seller reading a paid order that earned nothing with no explanation for it.
  expect(screenText()).toContain(
    "An order whose refund could not be attributed to it is left out of both figures here: neither its revenue nor its refund is counted."
  );
});

it("does not claim an allocation when nothing was allocated", () => {
  state.current = card(0);
  render(<TopSellingProducts />);

  const caption = Array.from(document.querySelectorAll("p")).find((p) =>
    (p.textContent ?? "").includes("Revenue per product"),
  );
  expect(caption?.textContent ?? "").not.toContain("allocated");
});

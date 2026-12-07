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

  expect(screenText()).toContain("Total revenue (paid orders, net of refunds allocated by line value)");
  expect(screenText()).toContain("750 EGP");
});

it("labels the panel's total the same way as the header", () => {
  render(<TopSellingProducts />);

  // A header that names the refunds over a panel that does not is the same
  // half-honest card in a different spot.
  const named =
    screenText().split("Total revenue (paid orders, net of refunds allocated by line value)").length - 1;
  expect(named).toBeGreaterThanOrEqual(2);
});

it("does not leave the best-seller figure reading a different basis", () => {
  render(<TopSellingProducts />);

  expect(screenText()).toContain(
    "Best seller revenue (paid orders, net of refunds allocated by line value)",
  );
});

it("drops the refund phrase when nothing went back", () => {
  state.current = card(0);
  render(<TopSellingProducts />);

  expect(screenText()).toContain("Total revenue (paid orders)");
  expect(screenText()).not.toContain("refund");
});

it("says the per-product figures are allocated, and only when there is a refund", () => {
  render(<TopSellingProducts />);

  // A number that is divided rather than measured has to say so, in the caption
  // rather than a tooltip: an admin who reads the row must not have to hover.
  const caption = Array.from(document.querySelectorAll("p")).find((p) =>
    (p.textContent ?? "").includes("Revenue per product"),
  );
  expect(caption?.textContent ?? "").toContain("allocated by line value");
});

it("does not claim an allocation when nothing was allocated", () => {
  state.current = card(0);
  render(<TopSellingProducts />);

  const caption = Array.from(document.querySelectorAll("p")).find((p) =>
    (p.textContent ?? "").includes("Revenue per product"),
  );
  expect(caption?.textContent ?? "").not.toContain("allocated");
});

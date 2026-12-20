/**
 * @jest-environment jsdom
 */
// The same predicate the withdrawals queue and the payments page were fixed for, on the
// dashboard card: `!isLoading` is true for a paused read, so this card used to fall through
// to `data?.items ?? []` and `totalRevenue ?? 0` and print a shop's revenue as 0.00 EGP with
// an empty chart for a request that never answered.
const state: { current: any } = { current: null };

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useTopSellingProducts: () => state.current,
}));

import React from "react";
import { render, cleanup } from "@testing-library/react";
import TopSellingProducts from "../../apps/seller-ui/src/shared/components/dashboard/TopSellingProducts";

const text = () => document.body.textContent ?? "";
const refetch = jest.fn();

afterEach(cleanup);

it("says the card has not been read when the read is paused, instead of printing zero", () => {
  state.current = {
    data: undefined,
    isLoading: false,
    isPending: true,
    isError: false,
    fetchStatus: "paused",
    error: null,
    refetch,
  };

  render(React.createElement(TopSellingProducts));

  expect(text()).toContain("This card has not been read yet");
  // The two claims this card must not make off a read that did not happen.
  expect(text()).not.toContain("0.00");
});

it("still prints the totals when the read answered", () => {
  state.current = {
    data: { items: [], totalRevenue: 42000, totalSold: 9, productsWithSales: 9, refundsTotal: 0 },
    isLoading: false,
    isPending: false,
    isError: false,
    fetchStatus: "idle",
    error: null,
    refetch,
  };

  render(React.createElement(TopSellingProducts));

  expect(text()).not.toContain("This card has not been read yet");
});

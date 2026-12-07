/**
 * @jest-environment jsdom
 */
// Row 846. The card prints the shop's totals over every product with a sale and
// five rows under a caption that says "Revenue per product". With nine products
// sold, four of them are in the totals and in no row, and nothing on the card
// said so - a seller adding up the rows could not reach the number above them.
//
// The second shape is the empty one: when no product has a sale the card printed
// 0.00 EGP and 0 sold over a heading and a caption with nothing under them, and
// said nothing at all about why the list was blank.
//
// Read at fe478c64: the server's totals come from `sold`, every live product with
// a sale, and the rows are `ranked.slice(0, 5)`. A deleted product's lines are
// not in either - the order-items query is restricted to the live product ids -
// so the card does not carry money it cannot show; what it carries is rows it
// cannot show. This spec pins the sentence that says which is which, and the
// empty state, in the card's own words.
const state: { current: any } = { current: null };

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useTopSellingProducts: () => state.current,
}));

import { render, cleanup } from "@testing-library/react";
import TopSellingProducts from "../../apps/seller-ui/src/shared/components/dashboard/TopSellingProducts";

const product = (id: string, name: string) => ({
  id,
  name,
  totalSold: 10,
  revenue: 1000,
  rating: 4.5,
  category: "Category",
});

const text = () => document.body.textContent ?? "";

const fiveRows = () => [
  product("a", "Alpha"),
  product("b", "Bravo"),
  product("c", "Charlie"),
  product("d", "Delta"),
  product("e", "Echo"),
];

afterEach(cleanup);

describe("TopSellingProducts, the rows against the totals", () => {
  it("says the totals cover more products than the rows show", () => {
    state.current = {
      data: {
        items: fiveRows(),
        totalRevenue: 42000,
        totalSold: 90,
        productsWithSales: 9,
        refundsTotal: 0,
        grossRevenue: 42000,
      },
      isLoading: false,
      error: null,
      refetch: jest.fn(),
    };

    render(<TopSellingProducts />);

    const body = text();
    expect(body).toContain("cover all 9 products with sales");
    expect(body).toContain("top 5 by revenue");
  });

  it("says nothing about a subset when every product with a sale is on screen", () => {
    state.current = {
      data: {
        items: fiveRows(),
        totalRevenue: 5000,
        totalSold: 50,
        productsWithSales: 5,
        refundsTotal: 0,
        grossRevenue: 5000,
      },
      isLoading: false,
      error: null,
      refetch: jest.fn(),
    };

    render(<TopSellingProducts />);

    expect(text()).not.toContain("products with sales");
    expect(text()).not.toContain("top 5 by revenue");
  });

  it("says why the list is empty instead of printing a heading over nothing", () => {
    state.current = {
      data: {
        items: [],
        totalRevenue: 0,
        totalSold: 0,
        productsWithSales: 0,
        refundsTotal: 0,
        grossRevenue: 0,
      },
      isLoading: false,
      error: null,
      refetch: jest.fn(),
    };

    render(<TopSellingProducts />);

    const body = text();
    expect(body).toContain("No product you still have has sold yet");
    // The other thing a seller with a blank list needs: the card does not count
    // what they deleted, so a zero here is not a claim that nothing was ever sold.
    expect(body).toContain("deleted");
  });
  it("says the refunds figure is the orders' own money, so a deleted line's refund is inside it", () => {
    state.current = {
      data: {
        items: [product("a", "Alpha")],
        totalRevenue: 40,
        totalSold: 1,
        productsWithSales: 1,
        refundsTotal: 20,
        grossRevenue: 60,
        refundsUnattributed: false,
      },
      isLoading: false,
      error: null,
      refetch: jest.fn(),
    };

    render(<TopSellingProducts />);

    const body = text();
    expect(body).toContain("Refunds on these orders: 20.00 EGP");
    expect(body).toContain("refund on a line of a product you have deleted");
  });
});

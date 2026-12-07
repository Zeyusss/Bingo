/**
 * @jest-environment jsdom
 */
// Row 260: the card printed "Total Revenue" and "Units Sold" by reducing over
// the five products the endpoint returns. A shop with more products than that
// read a fraction of its revenue under a card that says Total. The numbers are
// the server's summary now; the rows are still the five.
const state: { current: any } = { current: null };

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useTopSellingProducts: () => state.current,
}));

import React from "react";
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

beforeEach(() => {
  state.current = {
    data: {
      items: [
        product("a", "Alpha"),
        product("b", "Bravo"),
        product("c", "Charlie"),
        product("d", "Delta"),
        product("e", "Echo"),
      ],
      // Nine products sold: the five above plus four that did not make the list.
      totalRevenue: 42000,
      totalSold: 90,
      productsWithSales: 9,
    },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  };
});

afterEach(cleanup);

describe("TopSellingProducts", () => {
  it("prints the shop's totals, not the sum of the five rows on screen", () => {
    render(<TopSellingProducts />);
    // The five rows are worth 5,000 and 50 units between them.
    expect(text()).toContain("42,000.00 EGP");
    expect(text()).toContain("90 sold");
    expect(text()).not.toContain("5,000.00 EGP");
  });

  it("still lists the five products it was given", () => {
    render(<TopSellingProducts />);
    for (const name of ["Alpha", "Bravo", "Charlie", "Delta", "Echo"]) {
      expect(text()).toContain(name);
    }
  });

  it("says zero, not a fraction of nothing, when the shop has no sales", () => {
    state.current = {
      data: { items: [], totalRevenue: 0, totalSold: 0, productsWithSales: 0 },
      isLoading: false,
      error: null,
      refetch: jest.fn(),
    };
    render(<TopSellingProducts />);
    expect(text()).toContain("0.00 EGP");
    expect(text()).toContain("0 sold");
  });
});

// Row 721: the refunds the net figure took out get their own line beneath it, so
// a seller can read the pair without adding the two numbers up themselves. When
// nothing went back the card still says only "paid orders" (the basis
// expression's own rule), so no zero refund is printed.
describe("TopSellingProducts, the refunds line", () => {
  it("names the refunds it took out on a line beneath the net figure", () => {
    state.current = {
      data: {
        items: [product("a", "Alpha")],
        totalRevenue: 42000,
        grossRevenue: 46000,
        refundsTotal: 4000,
        totalSold: 90,
        productsWithSales: 9,
      },
      isLoading: false,
      error: null,
      refetch: jest.fn(),
    };

    render(<TopSellingProducts />);

    const body = text();
    expect(body).toContain("42,000.00 EGP");
    const net = body.indexOf("42,000.00 EGP");
    const refunds = body.indexOf("Refunds allocated by line value: 4,000.00 EGP");
    expect(refunds).toBeGreaterThan(-1);
    // Beneath, not beside: the net figure is read first.
    expect(refunds).toBeGreaterThan(net);
  });

  it("prints no refunds line when nothing went back", () => {
    render(<TopSellingProducts />);

    expect(text()).not.toContain("Refunds allocated by line value");
  });
});

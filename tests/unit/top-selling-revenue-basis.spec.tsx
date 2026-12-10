/**
 * @jest-environment jsdom
 */
// Row 270: this card prints money at four places, and a basis named in one
// phrase at three of them and a shorter one at the fourth is still one card
// giving two answers. #819 settled the words ("paid orders, before refunds")
// and named them on the header, the stat tile and the caption over the rows;
// the best-seller line under the list still says only "(before refunds)", which
// drops the "paid orders" half and reads as a different exclusion from the one
// the rest of the card states.
//
// These cases hold the card to one phrase for one basis, so a fourth site
// cannot quietly pick up a spelling of its own again.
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
const mentions = (needle: string) => (text().split(needle).length - 1);

beforeEach(() => {
  state.current = {
    data: {
      items: [product("a", "Alpha"), product("b", "Bravo")],
      totalRevenue: 42000,
      totalSold: 90,
      productsWithSales: 9,
      refundsTotal: 900,
    },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  };
});

afterEach(cleanup);

describe("TopSellingProducts revenue basis", () => {
  it("names the basis on the best-seller figure in the card's own words", () => {
    render(<TopSellingProducts />);
    // The figure sits under the list, below the caption, so the caption does not
    // cover it: it needs the phrase itself.
    expect(text()).toContain(
      "Best seller revenue (paid orders, net of refunds, before recorded chargeback losses)",
    );
  });

  it("leaves no second spelling of the basis anywhere on the card", () => {
    render(<TopSellingProducts />);
    // Every refund phrase on the card has to be the full one: one card, one
    // phrase, one basis.
    expect(mentions("net of refunds")).toBe(
      mentions("paid orders, net of refunds, before recorded chargeback losses"),
    );
  });

  it("still names the basis at every place the card prints money", () => {
    render(<TopSellingProducts />);
    // Header, stat tile, row caption, best seller.
    expect(
      mentions("paid orders, net of refunds, before recorded chargeback losses"),
    ).toBeGreaterThanOrEqual(4);
  });
});

describe("a card whose orders took nothing back", () => {
  it("says only what it can: paid orders, with no refund named", () => {
    state.current.data.refundsTotal = 0;
    render(<TopSellingProducts />);

    // Naming a refund of zero would be a claim about money that never moved.
    expect(mentions("refund")).toBe(0);
    expect(mentions("paid orders")).toBeGreaterThanOrEqual(4);
  });
});

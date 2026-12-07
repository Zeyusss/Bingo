/**
 * @jest-environment jsdom
 */
// Row 293: the card's header and its stat tile name the basis of the total, and
// the five product rows below them print money over the same set with no label
// at all. A caption on the totals does not travel down to the rows, so one card
// ends up half-labelled.
//
// The basis is net of refunds (settled 7 Dec), so the words now name the refunds
// the figure has already had taken out rather than the gross set #819 settled.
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

const caption = () =>
  Array.from(document.querySelectorAll("p")).find((p) =>
    (p.textContent ?? "").includes("Revenue per product"),
  );

beforeEach(() => {
  state.current = {
    data: {
      items: [product("a", "Alpha"), product("b", "Bravo"), product("c", "Charlie")],
      totalRevenue: 42000,
      totalSold: 90,
      productsWithSales: 9,
      refundsTotal: 1200,
    },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  };
});

afterEach(cleanup);

describe("TopSellingProducts row basis", () => {
  it("names the basis of the per-product figures, in the same words as the totals", () => {
    render(<TopSellingProducts />);
    const label = caption();
    expect(label?.textContent ?? "").toContain(
      "paid orders, net of 1,200.00 EGP refunds, allocated by line value",
    );
  });

  it("says it once for the list, not once per row", () => {
    render(<TopSellingProducts />);
    const mentions = (document.body.textContent ?? "").match(/Revenue per product/g) ?? [];
    expect(mentions).toHaveLength(1);
  });

  it("puts the label above the rows it describes, and keeps them printing", () => {
    render(<TopSellingProducts />);
    const text = document.body.textContent ?? "";
    expect(text).toContain("1,000.00 EGP");
    const label = caption();
    const firstRow = Array.from(document.querySelectorAll("div")).find((div) =>
      (div.textContent ?? "").startsWith("Alpha"),
    );
    expect(label).toBeTruthy();
    expect(firstRow).toBeTruthy();
    // A caption below the money reads as a footnote to it; above, it is the
    // heading of the list.
    expect(
      label!.compareDocumentPosition(firstRow!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

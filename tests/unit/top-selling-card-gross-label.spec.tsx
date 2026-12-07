/**
 * @jest-environment jsdom
 */
// What the top-selling card's total counts.
//
// `saleOrderWhere` keeps `status: "Paid"` and refunded orders stay in it, so the
// card's total is gross: it includes orders whose money went back. The number is
// right and the label invited a net reading - "Total" - so the fix is the label,
// not the query. These cases fail on the label that did not say it.
import React from "react";
import { render, cleanup } from "@testing-library/react";

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useTopSellingProducts: () => ({
    data: {
      items: [
        {
          id: "p1",
          name: "Kettle",
          totalSold: 2,
          revenue: 1000,
          rating: 4.5,
          category: "Kitchen",
        },
      ],
      totalRevenue: 1000,
      totalSold: 3,
    },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
}));

jest.mock("framer-motion", () => ({
  motion: {
    div: ({ children, ...rest }: any) => <div {...rest}>{children}</div>,
  },
}));

jest.mock("@packages/utils/currency", () => ({
  formatEgp: (value: number) => `${value} EGP`,
}));

import TopSellingProducts from "../../apps/seller-ui/src/shared/components/dashboard/TopSellingProducts";

afterEach(cleanup);

const screenText = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

it("names the exclusion in the header total, so it cannot read as net", () => {
  render(<TopSellingProducts />);

  // One refunded Paid order is in this total; the label is the only thing that
  // can say so, because the arithmetic is unchanged.
  expect(screenText()).toContain("Total revenue (paid orders, before refunds)");
  expect(screenText()).toContain("1000 EGP");
});

it("labels the panel's total the same way as the header", () => {
  render(<TopSellingProducts />);

  const text = screenText();
  // Both places say it: a header that names the exclusion over a panel that does
  // not is the same half-honest card in a different spot.
  const named = text.split("Total revenue (paid orders, before refunds)").length - 1;
  expect(named).toBeGreaterThanOrEqual(2);
});

it("does not leave the best-seller figure reading as net either", () => {
  render(<TopSellingProducts />);

  // The words moved with the rest of the card (row 270): the figure now carries
  // the same phrase as the header and the tile. What this case holds is that the
  // best-seller figure names its basis at all, not which spelling it uses.
  expect(screenText()).toContain("Best seller revenue (paid orders, before refunds)");
});

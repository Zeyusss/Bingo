/**
 * @jest-environment jsdom
 */
// Row 721, the half the card could not answer. Two revenue figures sit on the same
// dashboard: this card's product revenue and the Total Revenue card's order totals.
// They are different populations - product lines before shipping and before any
// order discount, against what buyers were charged, which includes shippingFee and
// is net of discountAmount - so a seller reading 98,500 and 125,000 had no way to
// tell a refund from a scope difference from a bug.
//
// The response carries the gross beside the refunds it subtracted, the same pair the
// payments summary carries (row 407), and the card names the difference in words.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    order_cases: { findMany: jest.fn() },
    case_events: { findMany: jest.fn() },
  },
}));

let payload: any = {};
jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useTopSellingProducts: () => ({ data: payload, isLoading: false, error: null, refetch: () => undefined }),
}));

import prisma from "@packages/libs/prisma";
import { fetchShopTopSellingProducts } from "../../apps/seller-service/src/utils/dashboardData";
import TopSellingProducts from "../../apps/seller-ui/src/shared/components/dashboard/TopSellingProducts";

const db = prisma as any;

const CARD = {
  items: [{ id: "p1", name: "Rug", totalSold: 2, revenue: 400, rating: 4, category: "home" }],
  totalRevenue: 400,
  grossRevenue: 500,
  refundsTotal: 100,
  totalSold: 2,
  productsWithSales: 1,
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findMany.mockResolvedValue([]);
  db.case_events.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop1" });
  db.products.findMany.mockResolvedValue([
    { id: "p1", title: "Rug", category: "home", ratings: 4, images: [] },
  ]);
});

it("answers the gross the refunds came out of, as well as the refunds", async () => {
  db.order_items.findMany.mockResolvedValue([
    { productId: "p1", quantity: 1, price: 200, order: { id: "o1", total: 200, refundedMinor: 10000, refundStatus: "refunded" } },
    { productId: "p1", quantity: 1, price: 300, order: { id: "o2", total: 300, refundedMinor: null, refundStatus: null } },
  ]);

  const result: any = await fetchShopTopSellingProducts("seller-1");

  expect(result.grossRevenue).toBe(500);
  expect(result.refundsTotal).toBe(100);
  expect(result.totalRevenue).toBe(400);
  // The pair has to describe the same figure the card leads with. The identity
  // holds where every order in the set is attributed and no product line is
  // missing: an unattributed order (total 100, net 0, refunds 0) and an order
  // whose deleted line holds part of a refund (gross 10, refunds 100, net 0) both
  // break it, and nothing on the card prints grossRevenue for that to mislead.
  expect(result.grossRevenue - result.refundsTotal).toBeCloseTo(result.totalRevenue, 10);
});

// Row 721's sentence came out on 7 Dec: on this card the total is a sum of line
// values with the refund allocated across them, so "X before Y went back" described
// an allocation as though it were a measurement. The response still answers
// `grossRevenue` and nothing reads it; a real gross has to be computed at order
// level from the order's own total, not summed from line allocations.
it("prints no refund figure and no before-refunds claim anywhere on the card", () => {
  payload = CARD;
  const html = renderToStaticMarkup(<TopSellingProducts />);

  expect(html).not.toContain("went back");
  expect(html).not.toContain("before refunds");
  expect(html).not.toContain("EGP refunds");
  expect(html).toContain("net of refunds");
});

it("still prints no refund figure when nothing went back", () => {
  payload = { ...CARD, refundsTotal: 0, grossRevenue: 400, totalRevenue: 400 };
  const html = renderToStaticMarkup(<TopSellingProducts />);

  expect(html).not.toContain("went back");
  expect(html).not.toContain("refund");
});

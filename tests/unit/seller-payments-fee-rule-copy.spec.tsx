/**
 * @jest-environment jsdom
 */
// What the Payments page says about the fee on a refunded order.
//
// A fully refunded order prices its commission at zero, and the seller's screen printed "Platform
// fees: 0.00" with nothing beside it. A zero there has two readings and they point in opposite
// directions about the seller's money - the commission was returned, or the fee was never
// recorded - and the row that produced this case was filed on the wrong one of the two.
//
// The page now prints the rule under the figure, and names the rail when the platform paid the
// refund itself. These cases fail on the page that printed the figure alone.
//
// Row 4,412 measured the sentence against the arithmetic and found two cases its own rule does not
// cover: a part refund's share ROUNDS to the nearest piastre (so it can differ from the provider's
// reversal by one), and an order a coupon took to nothing KEEPS its whole fee, because the
// commission is taken before the coupon - where the sentence's rule predicts zero. A seller reading
// the old line on that order expected a commission back that was never coming. The sentence now
// states both, and `order-money-recorded-zero.spec.ts` pins the two figures it claims.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/payments",
}));

import React from "react";
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import SellerPayments from "../../apps/seller-ui/src/app/(routes)/dashboard/payments/page";

const http = axiosInstance as any;

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SellerPayments)),
  );
};

const summaryWith = (extra: Record<string, unknown>) => ({
  data: {
    orders: [],
    payments: [],
    pagination: { page: 1, limit: 10, total: 0, totalPages: 0, hasNext: false, hasPrev: false },
    summary: { totalRevenue: 0, totalPayments: 0, platformFeeTotal: 0, sellerEarnings: 0, ...extra },
  },
});

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the fee line on a refunded order", () => {
  it("prints the rule that makes a zero readable", async () => {
    http.get.mockResolvedValue(summaryWith({}));

    renderPage();

    await waitFor(() => {
      expect(document.body.textContent || "").toContain(
        "Fees on refunded orders are counted on what the buyer kept: a full refund returns the commission, a part refund returns its share rounded to the nearest piastre.",
      );
    });
  });

  it("says that an order a coupon took to nothing keeps its whole fee", async () => {
    // The case the old sentence left out, and the one where its own rule points the wrong way: the
    // buyer kept nothing, so "counted on what the buyer kept" reads as a commission returned.
    http.get.mockResolvedValue(summaryWith({}));

    renderPage();

    await waitFor(() => {
      expect(document.body.textContent || "").toContain(
        "An order a coupon took to nothing keeps its whole fee, because the commission is taken before the coupon and the discount is the shop's to carry",
      );
    });
  });

  it("keeps the by-hand count on the sentence whose subject it counts", async () => {
    // The seam the money lane caught: with the clause after the coupon sentence, "them" sat one
    // sentence away from its antecedent and read as a count of coupon-zeroed orders. The order of
    // the two clauses is the fix, so the order is what this pins.
    http.get.mockResolvedValue(summaryWith({ feeReturnedByHandCount: 2 }));

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      const byHand = text.indexOf("on 2 of them the platform paid the refund by hand");
      const coupon = text.indexOf("An order a coupon took to nothing keeps its whole fee");
      expect(byHand).toBeGreaterThan(-1);
      expect(coupon).toBeGreaterThan(-1);
      expect(byHand).toBeLessThan(coupon);
    });
  });

  it("names how many were returned by the platform when it paid the refund by hand", async () => {
    http.get.mockResolvedValue(summaryWith({ feeReturnedByHandCount: 2 }));

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain(
        "on 2 of them the platform paid the refund by hand, so the commission came back from it rather than from the card provider",
      );
    });
  });
});

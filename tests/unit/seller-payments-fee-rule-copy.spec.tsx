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
        "Fees on refunded orders are counted on what the buyer kept: a full refund returns the commission, a part refund returns its share.",
      );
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

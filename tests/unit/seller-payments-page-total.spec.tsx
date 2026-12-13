/**
 * @jest-environment jsdom
 */
// The seller's Payments page says what they earned.
//
// Row 16 of the merged audit: "Total Revenue" was `orders.reduce` over the rows
// on screen, so a seller with 25 paid orders read the total of the ten in front
// of them as their revenue, and the platform fee was recomputed in the browser
// from a 0.1 literal at two places instead of being the fee the server charged.
// This renders the page against a server that reports both figures and asserts
// the screen shows what the server said - including a fee that is not 10%, which
// is the case a client-side literal cannot get right.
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

// The page's own useQuery runs for real: mocking it would leave the fetch - the
// line this test is about - unexecuted, and the screen empty for the wrong
// reason.
const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SellerPayments)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

// One page of ten orders, and a summary that covers the twenty-five the filter
// matches. The page rows are also returned under `orders`, the shape the screen
// read before this fix, so the old code has everything it used to have and still
// has to get the total wrong on its own.
const pageRow = (id: string, total: number, fee: number, extra: Record<string, any> = {}) => ({
  id,
  total,
  platformFee: fee,
  sellerEarning: total - fee,
  paymentMethod: "Credit Card",
  status: "Paid",
  createdAt: "2026-12-01T10:00:00.000Z",
  user: { name: "Buyer" },
  ...extra,
});

const payload = (rows: any[]) => ({
  data: {
    payments: rows,
    orders: rows,
    pagination: { page: 1, limit: 10, total: 25, totalPages: 3, hasNext: true, hasPrev: false },
    summary: { totalRevenue: 25000, totalPayments: 25, platformFeeTotal: 3750, sellerEarnings: 21250 },
  },
});

describe("seller payments totals", () => {
  it("shows the server's revenue for every matching order, not the sum of the page", async () => {
    http.get.mockResolvedValue(payload(Array.from({ length: 10 }, (_, i) => pageRow(`o${i}`, 1000, 100))));

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("25,000.00");
      // The ten rows in front of the seller add up to this. It is not revenue.
      expect(text).not.toContain("10,000.00");
    });
  });

  it("renders the fee the server charged, even when it is not the 10% the page used to assume", async () => {
    // A 1000 order the server charges 150 on: a rate the client cannot know.
    http.get.mockResolvedValue(payload(Array.from({ length: 10 }, (_, i) => pageRow(`o${i}`, 1000, 150))));

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("150.00");
      expect(text).not.toContain("100.00");
    });
  });
});

describe("the refunds behind the total (row 407)", () => {
  it("prints what went back, so the net figure has a visible cause", async () => {
    http.get.mockResolvedValue({
      data: {
        payments: [pageRow("o1", 1000, 100)],
        pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasNext: false, hasPrev: false },
        summary: {
          totalRevenue: 1750,
          grossRevenue: 2400,
          refundsTotal: 650,
          totalPayments: 3,
          platformFeeTotal: 175,
          sellerEarnings: 1575,
        },
      },
    });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Refunds: 650.00 EGP");
      expect(text).toContain("before refunds 2,400.00 EGP");
      expect(text).toContain("1,750.00 EGP");
    });
  });

  it("says nothing about refunds when there are none", async () => {
    http.get.mockResolvedValue(payload([pageRow("o1", 1000, 100)]));

    renderPage();

    await waitFor(() => {
      expect(document.body.textContent || "").toContain("25,000.00");
    });
    expect(document.body.textContent || "").not.toContain("Refunds:");
  });
});

describe("an order whose fee was never recorded", () => {
  it("says so in both columns, and says the totals leave it out", async () => {
    // The column defaults to 0, so a card order reading 0 cannot be told apart
    // from one that was never written. The server answers null, and the page has
    // to print words: 0.00 would claim the platform took nothing on this order,
    // and "None (cash)" would claim it was paid at the door.
    http.get.mockResolvedValue({
      data: {
        payments: [
          { ...pageRow("legacy", 1000, 0), platformFee: null, sellerEarning: null, feeRecorded: false },
        ],
        pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasNext: false, hasPrev: false },
        summary: {
          totalRevenue: 1000,
          totalPayments: 1,
          platformFeeTotal: 0,
          sellerEarnings: 0,
          unrecordedFeePayments: 1,
        },
      },
    });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Not recorded");
      expect(text).toContain("1 order left out: no recorded fee");
      expect(text).not.toContain("None (cash)");
    });
  });
});

// The headline, and the sentence that explains a total deducting less than the losses
// recorded. It is pinned here as well as on the dashboard because the two surfaces print the
// same statement, and a sentence that drifts on one of them is how a seller reads two
// explanations for one number.
describe("the earnings headline (row 1820)", () => {
  it("leads with earnings and names revenue before fees beside it", async () => {
    http.get.mockResolvedValue({
      data: {
        payments: [pageRow("o1", 1000, 100)],
        pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasNext: false, hasPrev: false },
        summary: {
          totalRevenue: 1000,
          earningsAfterLossesTotal: 900,
          lossesDeductedTotal: 0,
          lossesExceedingEarningTotal: 0,
          totalPayments: 1,
          platformFeeTotal: 100,
          sellerEarnings: 900,
          unrecordedFeePayments: 0,
        },
      },
    });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Your earnings: 900.00");
      expect(text).toContain("Revenue before fees: 1,000.00");
      // The fee-inclusive figure is no longer offered as the seller's money.
      expect(text).not.toContain("Total Revenue");
    });
  });

  it("says when a recorded loss had nothing left to absorb on its own order", async () => {
    http.get.mockResolvedValue({
      data: {
        payments: [pageRow("o1", 1000, 100)],
        pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasNext: false, hasPrev: false },
        summary: {
          totalRevenue: 900,
          earningsAfterLossesTotal: 800,
          lossesDeductedTotal: 100,
          lossesExceedingEarningTotal: 450,
          totalPayments: 1,
          platformFeeTotal: 100,
          sellerEarnings: 900,
          unrecordedFeePayments: 0,
        },
      },
    });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Chargebacks deducted: 100.00");
      expect(text).toContain(
        "450.00 EGP of recorded losses found nothing left to absorb on its own order and is not deducted here",
      );
    });
  });
});

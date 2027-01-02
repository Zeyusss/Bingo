/**
 * @jest-environment jsdom
 */
// The Payments page names a chargeback loss as a loss, not as a refund (row 1366).
//
// The page's headline was "Your earnings": a true sum of what the paid orders in the filter
// earned, and not what the seller can be paid. The wallet credits an order when it is
// delivered and releases it after the shop's delay, so a shop that had earned 2,700.00 and
// could withdraw nothing read 2,700.00 as its balance and then found the withdrawal form
// offering 0.00. Both figures are on the page now, each labelled, and the withdrawable one is
// the wallet's own answer, read from the endpoint the withdrawals page reads.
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
import { chargebackRevenueEffectLine } from "@packages/utils/chargeback-close-copy";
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

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});


const paymentsBody = (refunds: number, losses: number) => ({
  payments: [],
  pagination: { page: 1, limit: 10, total: 0, totalPages: 1, hasNext: false, hasPrev: false },
  summary: {
    totalRevenue: 300,
    grossRevenue: 500,
    refundsTotal: refunds,
    lossesTotal: losses,
    totalPayments: 3,
    platformFeeTotal: 300,
    sellerEarnings: 300,
    earningsAfterLossesTotal: 300,
    lossesDeductedTotal: 0,
    lossesExceedingEarningTotal: 0,
    unrecordedFeePayments: 0,
  },
});

const walletBody = {
  wallet: { availableMinor: 30000, pendingReleaseMinor: 0, withdrawalsOpen: true },
  statement: [],
};

const serve = (refunds: number, losses: number) => {
  http.get.mockImplementation((url: string) =>
    String(url).includes("/seller/wallet")
      ? Promise.resolve({ data: walletBody })
      : Promise.resolve({ data: paymentsBody(refunds, losses) }),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("a chargeback loss is its own line, not part of the refunds", () => {
  it("prints the refunds and the losses as two figures with two labels", async () => {
    // The defect: 150 refunded and 50 taken by the bank read as "Refunds: 200.00" - money the
    // seller never sent back, under a word that says they did.
    serve(150, 50);

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Refunds: 150.00 EGP");
    });
    const text = document.body.textContent || "";
    // Named for what it is: a revenue effect over the orders the filter matched, not money taken
    // out of the wallet (that figure has its own pill, from the wallet payload).
    expect(text).toContain(chargebackRevenueEffectLine(50));
    // The refunds line does not carry the loss, and the loss line is not a second refunds line.
    expect(text).not.toContain("Refunds: 200.00 EGP");
  });

  it("prints no losses line on a shop that has none", async () => {
    serve(150, 0);

    renderPage();

    await waitFor(() => {
      expect(document.body.textContent || "").toContain("Refunds: 150.00 EGP");
    });
    expect(document.body.textContent || "").not.toContain("Chargeback losses on these orders");
  });
});

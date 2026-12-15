/**
 * @jest-environment jsdom
 */
// The Payments page must not show one figure a seller can read as money they can withdraw.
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

const paymentsBody = (earnings: number) => ({
  payments: [],
  pagination: { page: 1, limit: 10, total: 0, totalPages: 1, hasNext: false, hasPrev: false },
  summary: {
    totalRevenue: earnings,
    grossRevenue: earnings,
    refundsTotal: 0,
    totalPayments: 3,
    platformFeeTotal: 300,
    sellerEarnings: earnings,
    earningsAfterLossesTotal: earnings,
    lossesDeductedTotal: 0,
    lossesExceedingEarningTotal: 0,
    unrecordedFeePayments: 0,
  },
});

const walletBody = (availableMinor: number) => ({
  wallet: { availableMinor, pendingReleaseMinor: 120000, withdrawalsOpen: true },
  statement: [],
});

const serve = (options: { earnings: number; availableMinor?: number; walletFails?: boolean }) => {
  http.get.mockImplementation((url: string) => {
    if (String(url).includes("/seller/wallet")) {
      return options.walletFails
        ? Promise.reject(new Error("the wallet could not be read"))
        : Promise.resolve({ data: walletBody(options.availableMinor ?? 0) });
    }
    return Promise.resolve({ data: paymentsBody(options.earnings) });
  });
};

describe("the figure a seller can withdraw, beside the figure they earned", () => {
  it("prints the wallet's available balance and the payments' earnings, each with its own label", async () => {
    serve({ earnings: 2700, availableMinor: 150000 });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Available to withdraw: 1,500.00 EGP");
      expect(text).toContain("Your earnings: 2,700.00 EGP");
      // The withdrawable figure leads. A page that printed both and put the payment-derived one
      // first would pass every text assertion above and still leave the larger number as the
      // thing a seller reads first, which is the defect this is about.
      expect(text.indexOf("Available to withdraw")).toBeLessThan(text.indexOf("Your earnings"));
    });
  });

  it("reads zero as zero when the wallet holds nothing for orders this page has earned on", async () => {
    // The defect in one screen: 2,700.00 earned, nothing released, and the larger number was
    // the only one printed. A page that printed the earnings figure in this badge, or fell back
    // to it when the wallet held nothing, would pass a screen where both figures happen to be
    // equal and fail here.
    serve({ earnings: 2700, availableMinor: 0 });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Available to withdraw: 0.00 EGP");
      expect(text).toContain("Your earnings: 2,700.00 EGP");
    });
  });

  it("says the balance could not be read rather than printing zero for it", async () => {
    serve({ earnings: 2700, walletFails: true });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Available to withdraw: could not be read just now");
      expect(text).not.toContain("Available to withdraw: 0.00 EGP");
    });
  });

  it("does not turn a payload with no figure into a balance of zero", async () => {
    // `Number(null)` is 0 and finite, so a guard built on Number() alone takes the figure arm and
    // prints "0.00 EGP" for a read that never answered the question. The route sends a number
    // today; the sentence has to be true when it does not.
    http.get.mockImplementation((url: string) =>
      String(url).includes("/seller/wallet")
        ? Promise.resolve({ data: { wallet: { availableMinor: null }, statement: [] } })
        : Promise.resolve({ data: paymentsBody(2700) }),
    );

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Available to withdraw: could not be read just now");
      expect(text).not.toContain("Available to withdraw: 0.00 EGP");
    });
  });

  it("names the release rule and says the balance ignores the filters", async () => {
    serve({ earnings: 2700, availableMinor: 150000 });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("releases it 7 days later");
      expect(text).toContain("the filters below do not change it");
    });
  });
});

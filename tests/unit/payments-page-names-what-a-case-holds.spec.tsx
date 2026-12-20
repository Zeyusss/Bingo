/**
 * @jest-environment jsdom
 */
// Row 890: the payments summary had no held or frozen term at all.
//
// A case freezes an order's money while it decides, and the wallet already knows that figure -
// `heldMinorForShop` is the one place a hold is computed, and the withdrawals page names it. This
// page did not: "Your earnings" counted a frozen order's money (true, it was earned) while nothing
// anywhere on the page said part of it was not the seller's to withdraw. A seller read the headline
// as their balance and found the withdrawal form offering less.
//
// So the hold is named beside the earnings figure rather than taken out of it, and the figure is
// read from the wallet payload the available figure already comes from - one subtraction, one
// number, so this page cannot disagree with the withdrawals page about the same shop.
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

// heldMinor is minor units, like availableMinor: the wallet route sends both the same way.
const walletBody = (availableMinor: number, heldMinor?: number) => ({
  wallet: {
    availableMinor,
    pendingReleaseMinor: 120000,
    withdrawalsOpen: true,
    ...(heldMinor === undefined ? {} : { heldMinor }),
  },
  statement: [],
});

const serve = (options: { earnings: number; availableMinor?: number; heldMinor?: number; walletFails?: boolean }) => {
  http.get.mockImplementation((url: string) => {
    if (String(url).includes("/seller/wallet")) {
      return options.walletFails
        ? Promise.reject(new Error("the wallet could not be read"))
        : Promise.resolve({ data: walletBody(options.availableMinor ?? 0, options.heldMinor) });
    }
    return Promise.resolve({ data: paymentsBody(options.earnings) });
  });
};

const text = () => document.body.textContent || "";

it("names what a case is holding, beside the earnings figure that counts it", async () => {
  // A shop that earned 2,700.00, can withdraw 2,200.00, and has 500.00 frozen by an open case.
  serve({ earnings: 2700, availableMinor: 220000, heldMinor: 50000 });
  renderPage();

  await waitFor(() => expect(text()).toContain("Your earnings: 2,700.00 EGP"));
  // The figure, from the wallet's own number - 50000 minor units, printed as money.
  await waitFor(() => expect(text()).toContain("Held by a case: 500.00 EGP"));
  // And what it means: still in the headline, not the seller's to withdraw.
  expect(text()).toContain("counted in your earnings above");
  // The mutation that decides this case: drop the badge and both of these fail.
  expect(document.querySelector('[data-testid="held-pill"]')).toBeTruthy();
});

it("keeps the held money inside the earnings figure rather than quietly subtracting it", async () => {
  // The money was earned. Taking it out of the headline would be a second answer to "what did I
  // earn", and the seller would have no way to see the order that is frozen.
  serve({ earnings: 2700, availableMinor: 220000, heldMinor: 50000 });
  renderPage();

  await waitFor(() => expect(text()).toContain("Your earnings: 2,700.00 EGP"));
  expect(text()).toContain("Held by a case: 500.00 EGP");
  // Not netted: 2,700.00 is still the headline, and 2,200.00 is still only the withdrawable figure.
  expect(text()).toContain("Available to withdraw: 2,200.00 EGP");
});

it("says nothing about a hold when nothing is held", async () => {
  serve({ earnings: 2700, availableMinor: 270000, heldMinor: 0 });
  renderPage();

  await waitFor(() => expect(text()).toContain("Your earnings: 2,700.00 EGP"));
  expect(text()).not.toContain("Held by a case");
  expect(document.querySelector('[data-testid="held-pill"]')).toBeNull();
});

it("prints the state of the read, not a zero, when the wallet cannot be read", async () => {
  // A zero here would be a statement about the shop - "no case is holding your money" - made from
  // a read that failed. The available badge already refuses to make it.
  serve({ earnings: 2700, walletFails: true });
  renderPage();

  await waitFor(() => expect(text()).toContain("Your earnings: 2,700.00 EGP"));
  await waitFor(() => expect(text()).toContain("Held by a case: could not be read just now"));
  expect(text()).not.toContain("Held by a case: 0.00 EGP");
});

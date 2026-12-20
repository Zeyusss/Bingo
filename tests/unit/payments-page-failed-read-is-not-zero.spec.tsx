/**
 * @jest-environment jsdom
 */
// The Payments page in an outage: a failed read is not a shop that earned nothing.
//
// Measured on the running stack with order-service killed, the page read "Available to withdraw:
// could not be read just now" beside "Your earnings: 0.00 EGP", "Revenue before fees: 0.00 EGP",
// "Platform fees: 0.00 EGP" and "0 payments" over "No confirmed payments yet". One of those five
// was a fact about the request; the other four were statements about the seller's shop that the
// page could not support. #1846 made this distinction for the wallet figure; this pins it for the
// rest of the page.
//
// The pairing is the point: the failure case alone would pass on a page that never printed a
// figure, so every figure here is also pinned at a real zero.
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
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SellerPayments)),
  );
};

const EMPTY_PAGE = {
  payments: [],
  pagination: { page: 1, limit: 10, total: 0, totalPages: 1, hasNext: false, hasPrev: false },
  summary: {
    totalRevenue: 0,
    grossRevenue: 0,
    refundsTotal: 0,
    totalPayments: 0,
    platformFeeTotal: 0,
    sellerEarnings: 0,
    earningsAfterLossesTotal: 0,
    lossesDeductedTotal: 0,
    lossesExceedingEarningTotal: 0,
    unrecordedFeePayments: 0,
    atRiskTotal: 0,
    owedTotal: 0,
    owedUnknownCount: 0,
    owedVerifyingCount: 0,
    releaseDelayDays: 7,
  },
};

// The badges, cut out of the page so an assertion about them cannot be satisfied by a figure in
// the table or the wallet pill.
const badgeText = () => document.body.textContent || "";

// The wallet pill has its own spec and its own rule; these cases are about the page's own figures,
// so it is served a plain zero and kept out of the assertions.
// `heldMinor: 0` is part of the fixture because the wallet route sends it: a shop with nothing
// held is a real zero on that badge too, and the case below is about real zeros printing as zeros
// rather than as the state of a read. Leaving it out made the held badge say "could not be read"
// on a payload that had simply never carried the field - a fact about the fixture, not the page.
const serve = (payments: any, wallet: any = { data: { wallet: { availableMinor: 0, heldMinor: 0 } } }) => {
  http.get.mockImplementation((url: string) =>
    String(url).includes("/seller/wallet") ? Promise.resolve(wallet) : Promise.resolve(payments),
  );
};

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(cleanup);

it("prints no figure for any of the three when the read fails", async () => {
  // Both reads fail: the outage this row was measured in.
  http.get.mockRejectedValue(new Error("order-service is down"));

  renderPage();

  await waitFor(() => {
    const text = badgeText();
    // The three money badges name the state of the request instead of a number.
    expect(text).toContain("Your earnings: could not be read");
    expect(text).toContain("Revenue before fees: could not be read");
    expect(text).toContain("Platform fees: could not be read");
    // No figure at all, from any of them. What this assertion cannot see: on a card that prints a
    // figure and its unit in separate spans, a "0.00 EGP" can be on screen while this regex finds
    // nothing, so it is not what holds this line. The three assertions above are - they read the
    // label and the state word together. This one is kept for the "and nowhere else on the card"
    // reading and should not be trusted further.
    expect(text).not.toMatch(/0\.00 EGP/);
    // The count is a figure too, and the list is not empty - it is unread.
    expect(text).not.toContain("0 payments");
    expect(text).toContain("payments could not be read");
    expect(text).toContain("Could not read your payments just now");
    expect(text).not.toContain("No confirmed payments yet");
  });
});

it("still prints a real zero as zero on every badge, and an empty list as empty", async () => {
  // The other half of the pair. A page that never printed a figure would pass the case above.
  serve({ data: EMPTY_PAGE });

  renderPage();

  await waitFor(() => {
    const text = badgeText();
    expect(text).toContain("Your earnings: 0.00 EGP");
    expect(text).toContain("Revenue before fees: 0.00 EGP");
    expect(text).toContain("Platform fees: 0.00 EGP");
    expect(text).toContain("0 payments");
    expect(text).toContain("No confirmed payments yet");
    expect(text).not.toContain("could not be read");
  });
});

it("prints a shop's own figures when the read answers", async () => {
  // A third case, so neither of the two above can pass on a page that ignores the payload: the
  // numbers on screen are the ones the server sent.
  serve({
    data: {
      ...EMPTY_PAGE,
      pagination: { page: 1, limit: 10, total: 4, totalPages: 1, hasNext: false, hasPrev: false },
      summary: { ...EMPTY_PAGE.summary, earningsAfterLossesTotal: 21250, totalRevenue: 25000, platformFeeTotal: 3750 },
    },
  });

  renderPage();

  await waitFor(() => {
    const text = badgeText();
    expect(text).toContain("Your earnings: 21,250.00 EGP");
    expect(text).toContain("Revenue before fees: 25,000.00 EGP");
    expect(text).toContain("Platform fees: 3,750.00 EGP");
    expect(text).toContain("4 payments");
  });
});

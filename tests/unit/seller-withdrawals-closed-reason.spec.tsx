/**
 * @jest-environment jsdom
 */
// The closed withdrawals panel prints the sentence the route would refuse with, not a promise.
//
// It used to read "the button below turns on the day payouts open". There is no such day:
// withdrawals are gated on WITHDRAWALS_OPEN, a constant set to false with no environment
// variable, settings row, admin control or scheduled date anywhere in the tree that can turn it
// on. So the page promised a seller a day that the product cannot reach, on the page where their
// money is, and the server already owned an honest sentence for the same state. The panel now
// prints withdrawalAvailabilityRefusal(), which is what the request route refuses with.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));
jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import React from "react";
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { WITHDRAWALS_CLOSED_REASON } from "@packages/utils/seller-payout-destinations";
import { formatEgp } from "@packages/utils/currency";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const renderPage = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnMount: false } },
  });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

beforeEach(() => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          // The server says withdrawals are closed, which is what WITHDRAWALS_OPEN makes it say.
          wallet: { currency: "EGP", withdrawalsOpen: false, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0 },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: { success: true, destinations: [], rails: [], coolingMinutes: 1440 },
      });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  });
});
afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("prints the reason the route would give, and promises no day", async () => {
  renderPage();

  await waitFor(() => expect(screen.getByText(WITHDRAWALS_CLOSED_REASON)).toBeTruthy());

  // The sentence that was there before is gone from the rendered page.
  expect(document.body.textContent).not.toMatch(/the day payouts open/i);
  // And what is there is the server's own words about what the figure means.
  expect(document.body.textContent).toMatch(/refunds and chargebacks/i);
});

// The other direction, so the case above is not one that passes on a page that never loaded:
// with the wallet reporting withdrawals open, the refusal is not on the page at all.
it("does not print the closed reason when the wallet says withdrawals are open", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", withdrawalsOpen: true, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0 },
        },
      });
    }
    return Promise.resolve({
      data: { success: true, destinations: [], rails: [], coolingMinutes: 1440, withdrawals: [] },
    });
  });

  renderPage();

  // The wallet has landed: the balance is drawn rather than the loading dash.
  await screen.findAllByText(formatEgp(45000 / 100));
  expect(screen.queryByText(WITHDRAWALS_CLOSED_REASON)).toBeNull();
});

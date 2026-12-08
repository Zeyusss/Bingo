/**
 * @jest-environment jsdom
 */
// "Paid" with nothing behind it: the endpoint sends the rail's reference and when it settled,
// and the seller's table showed neither, so a seller could not match the money to their own
// wallet or bank.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import React from "react";
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = (requests: any[]) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          wallet: {
            currency: "EGP",
            pendingRequestMinor: 0,
            availableMinor: 0,
            owedMinor: 0,
            withdrawalsOpen: false,
          },
          statement: [],
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [] } });
    }
    return Promise.resolve({ data: { withdrawals: requests } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("shows the reference and the date on a paid request", async () => {
  serve([
    {
      id: "w1",
      amountMinor: 45000,
      currency: "EGP",
      status: "paid",
      methodMasked: "0106 **** 4750",
      requestedAt: "2026-12-14T09:00:00.000Z",
      settledAt: "2026-12-15T11:20:00.000Z",
      payoutReference: "0f3a9c21",
    },
  ]);

  renderPage();

  await waitFor(() => expect(screen.getByText(/Reference 0f3a9c21/)).toBeTruthy());
  // The line starts at the day: the pill above it already says "Paid".
  expect(screen.getByText(/^15 Dec 2026 · Reference 0f3a9c21$/)).toBeTruthy();
});

it("says only what it has when a paid request carries no reference", async () => {
  serve([
    {
      id: "w2",
      amountMinor: 45000,
      currency: "EGP",
      status: "paid",
      methodMasked: "0106 **** 4750",
      requestedAt: "2026-12-14T09:00:00.000Z",
      settledAt: "2026-12-15T11:20:00.000Z",
      payoutReference: null,
    },
  ]);

  renderPage();

  await waitFor(() => expect(screen.getByText(/^15 Dec 2026$/)).toBeTruthy());
  expect(screen.queryByText(/Reference/)).toBeNull();
});

it("invents nothing when a paid request has neither", async () => {
  serve([
    {
      id: "w3",
      amountMinor: 45000,
      currency: "EGP",
      status: "paid",
      methodMasked: "0106 **** 4750",
      requestedAt: "2026-12-14T09:00:00.000Z",
    },
  ]);

  renderPage();

  await waitFor(() => expect(screen.getByText("Paid")).toBeTruthy());
  expect(screen.queryByText(/Reference/)).toBeNull();
  // The status cell carries the pill and nothing else: no invented date, no invented line.
  expect(screen.getByText("Paid").closest("td")?.textContent?.trim()).toBe("Paid");
});

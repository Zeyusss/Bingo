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
  // Below the md breakpoint the stacked layout puts a "Status" label in that same cell, so the
  // guard compares the cell text with the label removed, and refuses any digit in it at all.
  const statusCell = screen.getByText("Paid").closest("td");
  expect(statusCell?.textContent?.replace(/^Status/, "").trim()).toBe("Paid");

  expect(statusCell?.textContent).not.toMatch(/[0-9]/);
});

it("does not print an empty action line on a phone", async () => {
  serve([
    {
      id: "w4",
      amountMinor: 45000,
      currency: "EGP",
      status: "paid",
      methodMasked: "0106 **** 4750",
      requestedAt: "2026-12-15T09:00:00.000Z",
    },
    {
      id: "w5",
      amountMinor: 45000,
      currency: "EGP",
      status: "pending",
      methodMasked: "0106 **** 4750",
      requestedAt: "2026-12-14T09:00:00.000Z",
    },
  ]);

  renderPage();

  // "Action" is also the table's column header above md, so this counts the stacked labels.
  await waitFor(() => expect(screen.getAllByText("Action", { selector: "span" }).length).toBe(2));
  const [paidAction, pendingAction] = screen
    .getAllByText("Action", { selector: "span" })
    .map((label) => label.closest("td") as HTMLElement);
  // A stacked line whose whole content is a dash is clutter, so the paid row's action cell is
  // not rendered at narrow width at all - but it is still a table cell at md and up, where the
  // column has to be filled and the dash belongs.
  expect(String(paidAction.className).split(/\s+/)).toContain("hidden");
  expect(String(paidAction.className).split(/\s+/)).toContain("md:table-cell");
  expect(String(pendingAction.className).split(/\s+/)).toContain("block");
  expect(pendingAction.className).not.toContain("hidden");
});

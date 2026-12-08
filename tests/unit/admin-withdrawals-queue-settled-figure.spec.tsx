/**
 * @jest-environment jsdom
 */
// The queue printed only the amount that was asked for, so a payout the rail settled short read
// here as the full figure while the ledger debited the settled one. The seller's own screen says
// what arrived; the screen that releases the money has to agree with it.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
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
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const row = (settledMinor: number | null) => ({
  id: "w1",
  shopId: "66f1c2d3e4b5a69788796a01",
  sellerId: "66f1c2d3e4b5a69788796a02",
  amountMinor: 50000,
  settledMinor,
  currency: "EGP",
  methodType: "vodafone_cash",
  methodMasked: "0106 **** 4750",
  status: "paid",
  requestedAt: "2026-12-14T09:00:00.000Z",
  shopName: "Nour Crafts",
  sellerName: "Nour Hassan",
});

const serve = (withdrawals: any[]) => {
  http.get.mockImplementation(() => Promise.resolve({ data: { success: true, withdrawals } }));
};

const renderPage = async (text: string) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    React.createElement(QueryClientProvider, { client }, React.createElement(AdminWithdrawalsPage)),
  );
  await waitFor(() => expect(container.textContent).toContain(text));
  return container;
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("says what the rail paid when it settled below the request", async () => {
  serve([row(45000)]);
  const container = await renderPage("450");
  const text = container.textContent ?? "";
  // Both figures on the row: what was asked for, and what actually left the rail.
  expect(text).toContain("500");
  expect(text).toContain("450");
  expect(text).toContain("paid");
});

it("adds nothing when the rail paid the request in full", async () => {
  serve([row(50000)]);
  const container = await renderPage("500");
  expect(container.textContent ?? "").not.toContain("450");
});

it("adds nothing when the row carries no settled figure", async () => {
  serve([row(null)]);
  const container = await renderPage("500");
  expect(container.textContent ?? "").not.toContain("450");
});

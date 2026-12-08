/**
 * @jest-environment jsdom
 */
// An admin releases money from this table. It used to print the last six characters of the
// shop id, so this renders the queue and asserts the shop and the seller are named - and that
// a row whose shop is gone still reads as something, not as blank.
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
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = (withdrawals: any[]) => {
  http.get.mockImplementation(() => Promise.resolve({ data: { success: true, withdrawals } }));
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(AdminWithdrawalsPage)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("names the shop and the seller on each request", async () => {
  serve([
    {
      id: "w1",
      shopId: "66f1c2d3e4b5a69788796a01",
      sellerId: "66f1c2d3e4b5a69788796a02",
      amountMinor: 45000,
      currency: "EGP",
      methodType: "vodafone_cash",
      methodMasked: "0106 **** 4750",
      status: "pending",
      requestedAt: "2026-12-14T09:00:00.000Z",
      shopName: "Nour Crafts",
      sellerName: "Nour Hassan",
    },
  ]);

  renderPage();

  await waitFor(() => expect(screen.getByText("Nour Crafts")).toBeTruthy());
  expect(screen.getByText("Nour Hassan")).toBeTruthy();
  expect(screen.queryByText(/shop 796a01/)).toBeNull();
});

it("falls back to the id fragment when the shop is gone", async () => {
  serve([
    {
      id: "w2",
      shopId: "66f1c2d3e4b5a69788796a01",
      sellerId: "66f1c2d3e4b5a69788796a02",
      amountMinor: 18000,
      currency: "EGP",
      methodType: "vodafone_cash",
      methodMasked: "0106 **** 4750",
      status: "pending",
      requestedAt: "2026-12-14T09:00:00.000Z",
      shopName: null,
      sellerName: null,
    },
  ]);

  renderPage();

  await waitFor(() => expect(screen.getByText(/shop 796a01/)).toBeTruthy());
});

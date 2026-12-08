/**
 * @jest-environment jsdom
 */
// Row 1183, the admin queue: the row printed "wallet is 1,000.00 under zero" for a shop that was
// not under at all - it was holding 1,000 against a 1,000 request nobody had decided. The figure
// the row reads now comes from the same definition the seller's page uses.
//
// The two cases are the same queue with one figure moved: owed 0 with a hold and a request, which
// must print the balance and no sentence, and owed 1,000 from a debit, which must still print the
// sentence. A page that dropped the sentence altogether would pass the first and fail the second.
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

const rowOf = (over: Record<string, any>) => ({
  id: "w1",
  shopId: "shop1",
  sellerId: "sel1",
  amountMinor: 45000,
  currency: "EGP",
  methodType: "vodafone",
  methodMasked: "0106 **** 4750",
  status: "approved",
  requestedAt: "2026-12-10T09:00:00.000Z",
  shopName: "Nour Crafts",
  sellerName: "Nour",
  availableMinor: 0,
  owedMinor: 0,
  ...over,
});

const serve = (waiting: any[]) => {
  http.get.mockImplementation(() =>
    Promise.resolve({ data: { success: true, scope: "waiting", withdrawals: waiting } }),
  );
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

it("prints the balance, not a shortfall, for a shop holding what it asked for", async () => {
  // The state the seller's own page now reads as 0 owed: 1,000 held, 1,000 requested.
  serve([rowOf({ id: "w1", availableMinor: 0, owedMinor: 0, pendingRequestMinor: 100000, heldMinor: 100000 })]);

  renderPage();

  await waitFor(() => expect(screen.getByText(/Nour Crafts/)).toBeTruthy());
  expect(document.body.textContent).not.toMatch(/under zero/);
  // The row prints the balance, which is zero here - exactly the text, so a 450.00 in the same
  // table cannot be mistaken for it.
  expect(screen.getAllByText("0.00 EGP").length).toBeGreaterThanOrEqual(1);
});

it("still prints the shortfall for a shop that really owes it", async () => {
  serve([rowOf({ id: "w2", availableMinor: 0, owedMinor: 100000 })]);

  renderPage();

  await waitFor(() =>
    expect(document.body.textContent).toMatch(/wallet is 1,000\.00 EGP under zero/),
  );
});

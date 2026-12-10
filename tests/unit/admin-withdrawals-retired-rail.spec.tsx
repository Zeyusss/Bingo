/**
 * @jest-environment jsdom
 */
// An approved request on a rail we no longer pay is a request nobody can settle, and until
// this the queue said nothing about it: `stripe_connect` was retired on 8 Dec 2026, a new
// request on it is refused, and an existing row is read by nothing - not the decide path,
// not the seller's list, not the pay path, not the notifications. The row waited at
// approved with no rail behind it.
//
// Two things are asserted: the row carries the marker, and the queue offers a way to the
// rows themselves, because the failure this exists for is a row nobody scrolls to.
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
import { render, waitFor, cleanup, screen, within, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "wr_1",
  amountMinor: 150000,
  currency: "EGP",
  methodType: "stripe_connect",
  methodMasked: "acct_••••1",
  status: "approved",
  requestedAt: "2026-12-01T06:00:00Z",
  decidedAt: "2026-12-02T09:00:00Z",
  shopName: "Zagazig Paper Co",
  sellerName: "Omar Fathy",
  holderName: "Omar Fathy",
  destinationVerifiedStatus: "verified",
  availableMinor: 300000,
  owedMinor: 0,
  settlementExpectation: "working_days",
  ...over,
});

const serve = (withdrawals: any[], retiredRail: any = { count: withdrawals.length, types: ["stripe_connect"] }) => {
  http.get.mockImplementation(() =>
    Promise.resolve({ data: { success: true, withdrawals, retiredRail } }),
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

it("marks a request whose rail has been retired", async () => {
  serve([row()]);
  renderPage();
  await waitFor(() => expect(screen.getByText("Zagazig Paper Co")).toBeTruthy());

  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(tr).getByText("Rail retired")).toBeTruthy();
});

it("does not mark a request on a rail we still pay", async () => {
  serve([row({ methodType: "bank_card" })], { count: 0, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText("Zagazig Paper Co")).toBeTruthy());

  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(tr).queryByText("Rail retired")).toBeNull();
  // And with nothing on a retired rail there is no banner to read either.
  expect(screen.queryByText(/rail we no longer pay/)).toBeNull();
});

it("counts them over the whole queue, not over the page", async () => {
  // The page shows one row; the queue holds three. A count read off the page would say one,
  // and the two an admin cannot see are exactly the ones this is for.
  serve([row()], { count: 3, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText(/3 requests wait/)).toBeTruthy());
  expect(screen.getByText(/rail we no longer pay/)).toBeTruthy();
});

it("tells the admin the row can still be settled by hand", async () => {
  // The banner used to end by saying the row could not be paid from this screen, which was
  // false on the one screen that can record the hand payment and would have read as a
  // dead end on money that is already approved.
  serve([row()], { count: 1, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText(/1 request waits/)).toBeTruthy());
  expect(
    screen.getByText(/Nothing can be sent to that destination automatically\./),
  ).toBeTruthy();
  expect(screen.getByText(/Pay it by hand and record the settlement here/)).toBeTruthy();
  // And the control that does it is still there.
  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(tr).getByText("Mark paid")).toBeTruthy();
});

it("asks the server for just those rows when the admin presses the way in", async () => {
  serve([row()], { count: 1, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText(/1 request waits/)).toBeTruthy());

  fireEvent.click(screen.getByText("Show only those rows"));
  await waitFor(() =>
    expect(
      http.get.mock.calls.some((call: any[]) =>
        String(call[0]).includes("/order/api/admin/seller-withdrawals?rail=retired"),
      ),
    ).toBe(true),
  );
  await waitFor(() => expect(screen.getByText("Show the whole queue")).toBeTruthy());
});

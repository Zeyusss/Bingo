/**
 * @jest-environment jsdom
 */
// The queue's status pill ended in "Waiting" for every status that was not approved, so a
// declined request and a failed payout both wore the word that means nobody has decided yet.
// Both also offered "Mark paid", a button the route refuses because pay only leaves approved.
// This renders one declined row and one failed row and asserts what the admin actually reads.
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
import { render, waitFor, cleanup, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const row = (over: Record<string, any>) => ({
  id: "wr_1",
  amountMinor: 150000,
  currency: "EGP",
  methodType: "bank_card",
  methodMasked: "•••• 7712",
  status: "declined",
  requestedAt: "2026-12-09T06:00:00Z",
  decidedAt: "2026-12-09T10:00:00Z",
  shopName: "Zagazig Paper Co",
  sellerName: "Omar Fathy",
  holderName: "Omar Fathy",
  destinationVerifiedStatus: "verified",
  availableMinor: 300000,
  owedMinor: 0,
  ...over,
});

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

it("names a declined request as declined and prints why", async () => {
  serve([
    row({
      status: "declined",
      decisionNote: "The account name did not match the name on the card.",
    }),
  ]);
  renderPage();
  await waitFor(() => expect(screen.getByText("Zagazig Paper Co")).toBeTruthy());

  // Scoped to the row: the scope tabs carry the word "Waiting" as a filter label, so a
  // whole-screen absence assertion would fail on that long after this defect is gone.
  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(tr).queryAllByText("Waiting")).toHaveLength(0);
  expect(within(tr).getAllByText("Declined").length).toBeGreaterThan(0);
  expect(
    within(tr).getAllByText("The account name did not match the name on the card.").length,
  ).toBeGreaterThan(0);
});

it("names a failed payout as a payout failure, not as a decision outstanding", async () => {
  serve([
    row({
      status: "failed",
      decisionNote: "The post office refused the transfer: the account is closed.",
    }),
  ]);
  renderPage();
  await waitFor(() => expect(screen.getByText("Zagazig Paper Co")).toBeTruthy());

  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(tr).queryAllByText("Waiting")).toHaveLength(0);
  expect(within(tr).getAllByText("Payout failed").length).toBeGreaterThan(0);
  expect(
    within(tr).getAllByText("The post office refused the transfer: the account is closed.").length,
  ).toBeGreaterThan(0);
});

it("offers no pay or fail action on a row that is already decided", async () => {
  serve([row({ status: "declined", decisionNote: "Closed by the rail." })]);
  renderPage();
  await waitFor(() => expect(screen.getByText("Zagazig Paper Co")).toBeTruthy());

  expect(screen.queryAllByRole("button", { name: /mark paid/i })).toHaveLength(0);
  expect(screen.queryAllByRole("button", { name: /payout failed/i })).toHaveLength(0);
});

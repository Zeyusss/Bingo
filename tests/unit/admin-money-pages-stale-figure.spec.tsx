/**
 * @jest-environment jsdom
 */
// Two admin money pages asked half the predicate: `readStateOf` but never `readStateIsStale`.
//
// `readStateOf` answers "settled" whenever data is present, whatever the fetch is doing, so a
// figure on screen with a paused refetch behind it took the ordinary settled render and printed as
// current, with nothing saying when it was read. The seller's payments page asks both questions and
// says "as of the last read"; these are the same two answers for the two admin pages.
//
// The hook is mocked rather than axios: only the hook can answer the settled-paused shape, where
// data is present and `fetchStatus` is "paused". A never-settling axios promise is a read in
// flight, which is a different state.
let MODE: "pausedWithData" | "idleWithData" | "failed" = "idleWithData";

const settled = (data: any) => ({
  data,
  isLoading: false,
  isPending: false,
  isError: false,
  fetchStatus: "idle",
  refetch: jest.fn(),
});
const pausedWith = (data: any) => ({
  data,
  isLoading: false,
  isPending: false,
  isError: false,
  fetchStatus: "paused",
  refetch: jest.fn(),
});
const failed = () => ({
  data: undefined,
  isLoading: false,
  isPending: false,
  isError: true,
  fetchStatus: "idle",
  refetch: jest.fn(),
});

const PAYMENTS = { orders: [{ id: "o1" }, { id: "o2" }, { id: "o3" }], currentPage: 1, totalPages: 1, total: 3 };
const QUEUE = {
  rows: [{ id: "w1", shopId: "abc123", shopName: "Nour Hassan", amountMinor: 25000, status: "pending", requestedAt: "2026-12-18T07:00:00.000Z", destinationLabel: "Vodafone Cash - 56" }],
  asOf: "2026-12-18T08:00:00.000Z",
  hasMore: false,
  retiredRailCount: 0,
  withdrawalsOpen: true,
};

jest.mock("@tanstack/react-query", () => {
  const actual = jest.requireActual("@tanstack/react-query");
  return {
    ...actual,
    useQuery: (options: any) => {
      const key = JSON.stringify(options?.queryKey ?? []);
      const shape = MODE === "failed" ? () => failed() : MODE === "pausedWithData" ? pausedWith : settled;
      if (key.includes("admin-orders")) return shape(PAYMENTS);
      if (key.includes("admin-withdrawal-queue")) return shape(QUEUE);
      if (key.includes("admin-withdrawal-paid-queue")) return shape({ rows: [], hasMore: false });
      return shape(undefined);
    },
  };
});

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/payments",
}));

jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import React from "react";
import { render, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AdminPayments from "../../apps/admin-ui/src/app/dashboard/payments/page";
import AdminWithdrawals from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const renderPage = (page: React.ComponentType) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(React.createElement(QueryClientProvider, { client }, React.createElement(page)));
};
const textOf = () => (document.body.textContent || "").replace(/\s+/g, " ");

afterEach(() => {
  cleanup();
  MODE = "idleWithData";
});

it("marks the payments count as of the last read when the refetch behind it is paused", () => {
  MODE = "pausedWithData";
  renderPage(AdminPayments);
  expect(textOf()).toContain("3 payments as of the last read");
});

it("prints the payments count plainly when nothing is paused, so the suffix is not a label", () => {
  MODE = "idleWithData";
  renderPage(AdminPayments);
  const text = textOf();
  expect(text).toContain("3 payments");
  expect(text).not.toContain("as of the last read");
});

it("marks the queue's figures as of the last read when the refetch behind them is paused", () => {
  MODE = "pausedWithData";
  renderPage(AdminWithdrawals);
  expect(textOf()).toContain("as of the last read");
});

it("keeps the payload's own read time when nothing is paused", () => {
  MODE = "idleWithData";
  renderPage(AdminWithdrawals);
  const text = textOf();
  expect(text).toContain("as of ");
  expect(text).not.toContain("as of the last read");
});

it("says the queue could not be loaded on a rejected read, and states neither false sentence", () => {
  MODE = "failed";
  renderPage(AdminWithdrawals);
  const text = textOf();
  expect(text).toContain("Could not load the queue.");
  expect(text).not.toMatch(/Nothing is waiting/);
});

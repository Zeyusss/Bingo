/**
 * @jest-environment jsdom
 */
// The console an operator works answers "why is nothing coming through". With intake closed it
// answered with an empty queue, which is the same thing a quiet day looks like: the seller's own
// screen says in four places that withdrawals are not open yet, and this one said nothing. So the
// queue response now carries the flag the request route refuses on, and the header says it.
//
// Two directions, because a sentence like this can be wrong in either one: it must appear when the
// service says intake is closed, and it must not appear when the service says it is open or when
// the field is missing - an operator told the door is shut when it is not would stop chasing
// requests that are never coming, which is the failure this sentence exists to prevent.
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

const waitingRow = {
  id: "w1",
  shopId: "shop1",
  sellerId: "sel1",
  amountMinor: 89500,
  currency: "EGP",
  methodType: "bank",
  methodMasked: "**** 4750",
  status: "pending",
  requestedAt: "2026-12-10T09:00:00.000Z",
  shopName: "A Shop",
  sellerName: "A Seller",
  availableMinor: 12000,
  owedMinor: 0,
};

const serve = (extra: Record<string, unknown>) => {
  http.get.mockImplementation((url: string) =>
    Promise.resolve({
      data: {
        success: true,
        scope: String(url).includes("status=paid") ? "paid" : "waiting",
        withdrawals: String(url).includes("status=paid") ? [] : [waitingRow],
        ...extra,
      },
    }),
  );
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(AdminWithdrawalsPage)),
  );
};

const SENTENCE = /Intake is closed, so no new request can arrive/i;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("says intake is closed when the service says it is", async () => {
  serve({ withdrawalsOpen: false });
  renderPage();

  await waitFor(() => {
    expect(screen.getByText(SENTENCE)).toBeTruthy();
  });
});

it("says nothing about intake when it is open", async () => {
  serve({ withdrawalsOpen: true });
  renderPage();

  // The row itself, so the absence below is an absence after the queue answered and not an
  // absence while it was still loading - a case that never waits for the read would pass on a
  // page that had not asked.
  await waitFor(() => {
    expect(screen.getByText("A Shop")).toBeTruthy();
  });
  expect(screen.queryByText(SENTENCE)).toBeNull();
});

it("says nothing when the response does not carry the field at all", async () => {
  // An older service, or a proxy that strips it. The console must not claim the door is shut on
  // the strength of a field it was never given.
  serve({});
  renderPage();

  // The row itself, so the absence below is an absence after the queue answered and not an
  // absence while it was still loading - a case that never waits for the read would pass on a
  // page that had not asked.
  await waitFor(() => {
    expect(screen.getByText("A Shop")).toBeTruthy();
  });
  expect(screen.queryByText(SENTENCE)).toBeNull();
});

it("says nothing while the queue has not answered yet", async () => {
  // A read that never settles. The guard asks for `false`, not for "not true", so a pending read
  // is not a closed door: the console must not open with a sentence about intake being shut and
  // then take it back when the first page arrives.
  http.get.mockImplementation(() => new Promise(() => {}));
  renderPage();

  expect(screen.queryByText(SENTENCE)).toBeNull();
});

/**
 * @jest-environment jsdom
 */
// The column an admin reads before pressing pay: what the shop holds right now.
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
import { render, waitFor, cleanup, fireEvent, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = (withdrawals: any[], body: Record<string, any> = {}) => {
  http.get.mockImplementation(() =>
    Promise.resolve({ data: { success: true, withdrawals, ...body } }),
  );
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(AdminWithdrawalsPage)),
  );
};

const baseRow = {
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
};

const holdsCell = (container: HTMLElement) =>
  container.querySelectorAll("tbody tr td")[2]?.textContent ?? "";

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("shows what the shop holds beside the amount being asked for", async () => {
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("120.00 EGP"));
  expect(holdsCell(container)).not.toContain("short");
});

it("says when the shop is under zero, rather than showing a bare figure", async () => {
  serve([{ ...baseRow, availableMinor: 0, owedMinor: 20000 }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("200.00 EGP under zero"));
});

it("shows a dash, not zero, when the figure could not be read", async () => {
  serve([{ ...baseRow, availableMinor: null, owedMinor: null }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("—"));
  expect(holdsCell(container)).not.toContain("0.00 EGP");
});

it("says how much more a request needs than the shop holds", async () => {
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("needs 330.00 EGP more"));
});

it("says nothing about headroom when the shop holds enough", async () => {
  serve([{ ...baseRow, amountMinor: 45000, availableMinor: 90000, owedMinor: 0 }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("900.00 EGP"));
  expect(holdsCell(container)).not.toContain("more");
});

it("stamps the header with when the figures were read", async () => {
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }], {
    figuresAsOf: "2026-12-14T09:52:00.000Z",
  });

  const { container } = renderPage();

  await waitFor(() => expect(container.textContent).toMatch(/as of \d{2}:\d{2}/));
});

it("says the list was cut when it hit the hundred", async () => {
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }], { hasMore: true });

  const { container } = renderPage();

  await waitFor(() => expect(container.textContent).toContain("Showing the 100 oldest"));
});

it("echoes the promise stored at approval in the pay dialog", async () => {
  serve([
    {
      ...baseRow,
      status: "approved",
      availableMinor: 90000,
      owedMinor: 0,
      settlementExpectation: "Settles next business day when submitted before 2:00 PM",
    },
  ]);

  renderPage();

  await waitFor(() => expect(screen.getByText("Mark paid")).toBeTruthy());
  fireEvent.click(screen.getByText("Mark paid"));

  await waitFor(() =>
    expect(screen.getByText(/Promised to the seller at approval/)).toBeTruthy(),
  );
  expect(screen.getByText(/Settles next business day/)).toBeTruthy();
});

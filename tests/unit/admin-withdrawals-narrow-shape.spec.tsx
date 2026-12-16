/**
 * @jest-environment jsdom
 */
// The queue's table is 780px wide at its narrowest and the card it sits in is the viewport less
// 394px, so at 1024 the Decision column - Approve, Decline, Mark paid, Payout failed - sat past
// the card's right edge and no admin could press any of them. Below 1200 the same seven cells
// are laid out as one card per row. jsdom cannot measure layout, so this pins the anatomy: the
// header goes, every line carries its label, and each row still holds exactly one set of
// controls. The widths themselves are measured in the commit, in a browser.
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

const row = {
  id: "wr_1",
  amountMinor: 250000,
  currency: "EGP",
  methodType: "bank_card",
  methodMasked: "•••• 4242",
  status: "pending",
  requestedAt: "2026-12-10T06:00:00Z",
  decidedAt: null,
  shopName: "Bilbeis Home Supplies",
  sellerName: "Nour Hassan",
  holderName: "Nour Hassan",
  destinationVerifiedStatus: "verified",
  availableMinor: 900000,
  owedMinor: 0,
  destinationAddedAt: "2026-11-02T09:00:00Z",
};

const renderPage = async () => {
  http.get.mockImplementation(() => Promise.resolve({ data: { success: true, withdrawals: [row] } }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    React.createElement(QueryClientProvider, { client }, React.createElement(AdminWithdrawalsPage)),
  );
  await waitFor(() => expect(screen.getByText("Bilbeis Home Supplies")).toBeTruthy());
  return utils;
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("turns the table into one card per row below the breakpoint", async () => {
  const { container } = await renderPage();
  const table = container.querySelector("table") as HTMLElement;
  expect(table.className).toContain("max-[1199px]:block");

  // The header is the only thing that goes: the column names are the labels each line carries.
  const thead = container.querySelector("thead") as HTMLElement;
  expect(thead.className).toContain("max-[1199px]:hidden");

  const bodyRow = container.querySelector("tbody tr") as HTMLElement;
  expect(bodyRow.className).toContain("max-[1199px]:block");
  expect(bodyRow.className).toContain("max-[1199px]:rounded-xl");
  // The class itself, not a string that starts with it: the row also carries
  // max-[1199px]:border-gray-200, so a substring assertion stayed green with no border on it.
  // The class itself, not a string that starts with it: the row also carries
  // max-[1199px]:border-gray-200, so a substring assertion stayed green with no border on it.
  expect(bodyRow.className.split(/\s+/)).toContain("max-[1199px]:border");
});

it("keeps every value the table showed, each under its own label", async () => {
  const { container } = await renderPage();
  const bodyRow = container.querySelector("tbody tr") as HTMLElement;
  const text = bodyRow.textContent ?? "";

  for (const label of ["Amount", "After this request", "Destination", "Status"]) {
    expect(text).toContain(label);
  }
  expect(text).toContain("2,500.00 EGP");
  expect(text).toContain("9,000.00 EGP");
  expect(text).toContain("Bilbeis Home Supplies");
  expect(text).toContain("Nour Hassan");
});

it("keeps the row's controls inside the card, and only one set of them", async () => {
  const { container } = await renderPage();
  const bodyRow = container.querySelector("tbody tr") as HTMLElement;
  const buttons = Array.from(bodyRow.querySelectorAll("button"));
  expect(buttons).toHaveLength(2);
  expect(buttons.map((b) => (b.textContent ?? "").trim())).toEqual(["Approve", "Decline"]);

  const actionCell = buttons[0].closest("td") as HTMLElement;
  expect(actionCell.className).toContain("max-[1199px]:block");
  expect(actionCell.className).toContain("max-[1199px]:p-0");
});

it("drops the sideways-scroll shadow in the card shape and keeps it for the table", async () => {
  const { container } = await renderPage();
  const scroller = container.querySelector("table")?.parentElement as HTMLElement;
  // The shadow is an inline background on this element, so a plain utility cannot beat it:
  // the class is important-flagged, and that is the thing this pins.
  expect(scroller.className).toContain("max-[1199px]:!bg-none");
});

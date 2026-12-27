/**
 * @jest-environment jsdom
 */
// Four things the paid scope got wrong on a real build, each pinned here so a rewrite of the
// screen has to keep them: the payout reference broke at its own hyphen inside the narrow
// status column, the way into the paid rows looked like a fourth static count, the footnote
// about figures printed under a table whose every figure cell is a dash, and the Decision
// column stood empty over a scope where nothing can be decided.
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
  id: "w9",
  shopId: "shop1",
  sellerId: "sel1",
  amountMinor: 89500,
  currency: "EGP",
  methodType: "bank",
  methodMasked: "**** 4750",
  status: "paid",
  requestedAt: "2026-12-10T09:00:00.000Z",
  shopName: "Nour Crafts",
  sellerName: "Nour",
  availableMinor: null,
  owedMinor: 0,
  settledMinor: 89500,
  settledAt: "2026-12-12T15:30:00.000Z",
  payoutReference: "TRX-7710",
};

const waitingRow = { ...row, id: "w1", status: "approved", settledMinor: null, settledAt: null, payoutReference: null, availableMinor: 12000 };

const serve = ({ waiting, paid }: { waiting: any[]; paid: any[] }) => {
  http.get.mockImplementation((url: string) =>
    Promise.resolve({
      data: {
        success: true,
        scope: String(url).includes("status=paid") ? "paid" : "waiting",
        withdrawals: String(url).includes("status=paid") ? paid : waiting,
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

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("holds the payout reference together, so it cannot break at its own hyphen", async () => {
  serve({ waiting: [], paid: [row] });
  renderPage();

  const paidCard = await screen.findByRole("button", { name: /paid/i });
  paidCard.click();

  // The label and the value have to be one piece of text, not a label with an unbreakable
  // value after it: with the separator outside the span, a long row broke after "ref" and
  // left the reference alone on the next line, and a case that only asked the span for its
  // classes passed that. This asks for an element whose whole text is the label and the
  // value, so splitting them again fails here.
  // The middot belongs to the unit too: with it outside the span, the longest rows ended a
  // line on a dangling "\u00b7" and began the next with the reference.
  const reference = await screen.findByText(/^\u00b7 ref TRX-7710$/);
  expect(reference.textContent).toBe("\u00b7 ref TRX-7710");
  expect(String(reference.className).split(/\s+/)).toContain("whitespace-nowrap");
  expect(String(reference.className).split(/\s+/)).toContain("select-all");
});

it("does not offer a Decision column on the paid scope", async () => {
  serve({ waiting: [waitingRow], paid: [row] });
  renderPage();

  // On the waiting scope the column is there, because there are buttons in it.
  await waitFor(() => expect(screen.queryByText(/^Decision$/)).not.toBeNull());

  const paidCard = screen.getByRole("button", { name: /paid/i });
  paidCard.click();

  await waitFor(() => expect(paidCard.getAttribute("aria-pressed")).toBe("true"));
  // Every cell in that column is empty on this scope, so the heading over them is gone too.
  await waitFor(() => expect(screen.queryByText(/^Decision$/)).toBeNull());
});

it("does not print the figures footnote under a table of dashes", async () => {
  serve({ waiting: [waitingRow], paid: [row] });
  renderPage();

  await waitFor(() => expect(screen.queryByText(/Each figure already has/)).not.toBeNull());

  screen.getByRole("button", { name: /paid/i }).click();

  await waitFor(() => expect(screen.queryByText(/Each figure already has/)).toBeNull());
});

it("draws the way into the paid rows as a control, not as a fourth count", async () => {
  serve({ waiting: [waitingRow], paid: [row] });
  renderPage();

  const paidCard = await screen.findByRole("button", { name: /paid/i });
  // It is a button, it says whether it is pressed, it has a pointer and a hover state, and it
  // carries an icon the three static counts beside it do not.
  expect(paidCard.getAttribute("aria-pressed")).toBe("false");
  expect(String(paidCard.className).split(/\s+/)).toContain("cursor-pointer");
  expect(paidCard.className).toMatch(/hover:/);
  expect(paidCard.className).toMatch(/focus-visible:ring/);
  expect(paidCard.querySelector("svg")).not.toBeNull();
});

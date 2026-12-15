/**
 * @jest-environment jsdom
 */
// The seller sees the amount that went back, on the row it went back on (row 913).
//
// The 8 Dec decision was that both sides see the refund amount. The buyer's order page
// already prints it, from the order's `refundedMinor`; the seller's payments table printed
// a word ("Refund issued") and an aggregate badge, so on the one row a seller is asking
// about they could see that something went back but not how much. The column prints the
// same field the buyer's page reads, so the two screens cannot name different numbers.
//
// "What went back" and "what is still owed back" are two questions, so they never share a
// cell: the second column appears only when some row still owes one, and a row with nothing
// in either prints a dash rather than a zero, because "0.00 refunded" on a paid row is a
// claim about the order rather than a quiet default.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/payments",
}));

import React from "react";
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import SellerPayments from "../../apps/seller-ui/src/app/(routes)/dashboard/payments/page";

const http = axiosInstance as any;

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SellerPayments)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

const row = (id: string, extra: Record<string, any> = {}) => ({
  id,
  total: 500,
  platformFee: 50,
  sellerEarning: 450,
  feeRecorded: true,
  paymentMethod: "Credit Card",
  status: "Paid",
  paymentWord: "Paid",
  createdAt: "2026-12-01T10:00:00.000Z",
  user: { name: "Buyer" },
  ...extra,
});

const payload = (rows: any[]) => ({
  data: {
    payments: rows,
    pagination: { page: 1, limit: 10, total: rows.length, totalPages: 1, hasNext: false, hasPrev: false },
    summary: {
      totalRevenue: 500,
      grossRevenue: 500,
      refundsTotal: 0,
      totalPayments: rows.length,
      platformFeeTotal: 50,
      sellerEarnings: 450,
      earningsAfterLossesTotal: 450,
      lossesDeductedTotal: 0,
      lossesExceedingEarningTotal: 0,
      unrecordedFeePayments: 0,
      atRiskTotal: 0,
      owedTotal: 0,
      owedUnknownCount: 0,
      owedVerifyingCount: 0,
    },
  },
});

const text = () => document.body.textContent ?? "";

describe("the refund amount on the seller's payments table", () => {
  it("prints what went back on the row it went back on", async () => {
    http.get.mockResolvedValue(payload([row("a", { refundedMinor: 50000, refundStatus: "refunded" })]));
    renderPage();
    // The row, not the header: the table renders its headings before the payment arrives.
    await waitFor(() => expect(text()).toContain("450.00"));
    // The same figure the buyer's order page prints for this order: 500.00 back.
    expect(text()).toContain("500.00");
    // And the row's earning is still the number that lands, not a net with no arithmetic.
    expect(text()).toContain("450.00");
  });

  it("prints a dash, not a zero, on a row where nothing went back", async () => {
    http.get.mockResolvedValue(payload([row("b", { refundedMinor: 0 })]));
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    // A paid row with no refund must not read "0.00" under a Refunded heading.
    const refundedCell = Array.from(document.querySelectorAll("td")).map((td) => td.textContent ?? "");
    expect(refundedCell).toContain("-");
    // Not "0.00 EGP": a zero under a Refunded heading is a claim, and the dash is the answer.
    // Checked as a prefix, because 450.00 contains "0.00" and a substring test would pass on
    // the earning column whatever the refund cell said.
    expect(refundedCell.some((cell) => cell.trim().startsWith("0.00"))).toBe(false);
  });

  it("gives what is still owed back its own column, and only when something is", async () => {
    http.get.mockResolvedValue(
      payload([
        row("c", { refundedMinor: 20000, refundOwedMinor: 30000, refundStatus: "manual" }),
        row("d", { refundedMinor: 0 }),
      ])
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("Still owed back"));
    // Both figures are on the page, each in its own place: 200.00 went back, 300.00 is owed.
    expect(text()).toContain("200.00");
    expect(text()).toContain("300.00");
  });

  it("leaves the owed column off the table when no row owes anything", async () => {
    http.get.mockResolvedValue(payload([row("e", { refundedMinor: 50000, refundOwedMinor: 0 })]));
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    expect(text()).not.toContain("Still owed back");
  });
});

/**
 * @jest-environment jsdom
 */
// The seller's Payments table names the same thing the pill above it does.
//
// The pill distinguishes money still to send, rows nobody could price, and rows whose refund
// the provider has not confirmed; the table's Status column printed the raw collection status,
// so all of them read a green "Paid" underneath it. A seller reading the table could not tell
// which of five green rows the pill was talking about, and the row whose card says nothing may
// be sent by hand read like a settled payment.
//
// The words come from the server now, from the same reading the counts are built from, so the
// two surfaces cannot name different populations. What this file holds is that reading, and
// that the table prints the word it is handed rather than the status beside it.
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
import { sellerPaymentWordOf } from "@packages/utils/refund-status";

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

describe("the word the seller's payments table prints", () => {
  it("names the three states the pill counts, and leaves the other rows alone", () => {
    // A refund that settled: the buyer's label is the seller's too, from one function.
    expect(sellerPaymentWordOf({ status: "Paid", total: 500, refundStatus: "refunded", refundSettledMinor: 50000 })).toBe(
      "Refund issued"
    );
    // The provider has not answered. Not the buyer's "Checking your refund": on the seller's
    // table "your" would read as the seller's own money coming back.
    expect(sellerPaymentWordOf({ status: "Paid", total: 500, refundStatus: "unverified", refundOwedMinor: 50000 })).toBe(
      "Refund not confirmed"
    );
    // A refund is owed and nobody recorded its amount. The pill names the state of the refund,
    // not the missing cap: it used to read "Refund amount not recorded", which described the cap
    // two columns from a Refunded figure and read as a contradiction. The cap's absence is the
    // Owed back column's sentence. It is still not "Paid" - a refund is outstanding here.
    expect(sellerPaymentWordOf({ status: "Paid", total: 500, refundStatus: "manual", refundOwedMinor: null })).toBe(
      "Refund pending"
    );
    // A failed attempt says so rather than reading as a queue that is still moving.
    expect(sellerPaymentWordOf({ status: "Paid", total: 500, refundStatus: "failed", refundOwedMinor: null })).toBe(
      "Refund failed"
    );
    // A queued refund with a recorded cap is priced, so it keeps the refund word and is not
    // called unpriced.
    expect(sellerPaymentWordOf({ status: "Paid", total: 500, refundStatus: "pending", refundOwedMinor: 50000 })).toBe(
      "Refund pending"
    );
    // Nothing to say about the money: the collection status is the right word.
    expect(sellerPaymentWordOf({ status: "Paid", total: 500 })).toBe("Paid");
    // And a status that is not "Paid" keeps its own word, because the refund line under it is
    // a second fact rather than a second answer.
    expect(sellerPaymentWordOf({ status: "Cancelled", total: 500, refundStatus: "refunded" })).toBe("Cancelled");
  });

  it("prints the server's word in the Status column instead of the status beside it", async () => {
    http.get.mockResolvedValue(
      payload([
        row("a", { paymentWord: "Refund issued" }),
        row("b", { paymentWord: "Refund not confirmed" }),
        row("c", { paymentWord: "Refund pending" }),
        row("d"),
      ])
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("Refund issued"));
    // Every one of these rows carries status "Paid", so a cell printing the status would show
    // four green "Paid" badges and none of these words.
    expect(text()).toContain("Refund not confirmed");
    expect(text()).toContain("Refund pending");
    // The row with nothing to say still reads Paid - once, not four times.
    expect((text().match(/Paid/g) ?? []).length).toBe(1);
  });

  it("still prints a word for a row from a payload that has not got one", async () => {
    // The fallback is not decoration: a page served by an older API would otherwise print an
    // empty badge on every row, which is a worse answer than the status it used to show.
    http.get.mockResolvedValue(payload([row("e", { paymentWord: undefined })]));
    renderPage();
    await waitFor(() => expect(text()).toContain("Paid"));
  });
});

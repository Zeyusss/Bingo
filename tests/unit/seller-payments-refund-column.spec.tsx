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
import { sellerPaymentWordOf } from "../../packages/utils/refund-status";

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

const cellsOf = (rowIndex = 0): string[] => {
  const body = document.querySelectorAll("tbody tr")[rowIndex];
  if (!body) return [];
  return Array.from(body.querySelectorAll("td")).map((td) => td.textContent?.trim() ?? "");
};
// Column order on the table: Order ID, Buyer, Seller Earning, Platform Fee, Refunded,
// Owed back, Status, Date.
const REFUNDED = 4;
const OWED = 5;

describe("the refund amount on the seller's payments table", () => {
  it("prints what actually went back, from the settled figure", async () => {
    // `refundedMinor` is a cap that also carries reservations; `refundSettledMinor` is the
    // money the provider moved, and it is what the buyer's page and the row's own earning
    // are read from. A row whose cap is 500.00 with 200.00 settled must not tell the seller
    // 500.00 went back.
    // A status that does not claim the money went back, so the settled figure is the answer:
    // a refunded row answers with the cap even when the marker is smaller (see the case below).
    http.get.mockResolvedValue(
      payload([row("a", { refundedMinor: 50000, refundSettledMinor: 20000, refundStatus: "manual" })])
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    expect(cellsOf()[REFUNDED]).toContain("200.00");
    expect(cellsOf()[REFUNDED]).not.toContain("500.00");
  });

  it("prints a dash, not a zero, on a row where nothing went back", async () => {
    http.get.mockResolvedValue(payload([row("b", { refundedMinor: 0, refundSettledMinor: 0 })]));
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    expect(cellsOf()[REFUNDED]).toBe("-");
    expect(cellsOf()[OWED]).toBe("-");
  });

  it("keeps a committed but unsent refund out of the Refunded column", async () => {
    // A case reserved 200.00 and nothing has left: settled null, cap 200.00, owed 200.00.
    // Nothing has gone back, so Refunded says nothing; what is owed has its own column.
    http.get.mockResolvedValue(
      payload([row("c", { refundedMinor: 20000, refundSettledMinor: null, refundOwedMinor: 20000, refundStatus: "manual" })])
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    expect(cellsOf()[REFUNDED]).toBe("-");
    expect(cellsOf()[OWED]).toContain("200.00");
  });

  it("shows a partial refund in both columns, each with its own figure", async () => {
    // 500.00 order: 200.00 settled, 300.00 still owed. Two questions, two answers, and a
    // seller reading one for the other would think the money had gone.
    http.get.mockResolvedValue(
      payload([row("d", { refundedMinor: 50000, refundSettledMinor: 20000, refundOwedMinor: 30000, refundStatus: "manual" })])
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    expect(cellsOf()[REFUNDED]).toContain("200.00");
    expect(cellsOf()[OWED]).toContain("300.00");
  });

  it("prints the cap on a row whose status says refunded, so the row agrees with itself", async () => {
    // A refunded row with no settled marker. The status says the money went back,
    // netRevenueOf subtracts the cap for that status whatever the marker says, and the
    // earning under it was netted from that same figure - so a dash under Refunded makes the
    // row contradict the status beside it. The cap answers for this row and no other: a
    // committed-but-unsent refund on a status that does not claim to be refunded stays out.
    http.get.mockResolvedValue(
      payload([
        row("h", {
          // 220.00 earned + 50.00 refunded + 30.00 fee = the 300.00 order. A dash under
          // Refunded would leave the row visibly short of its own total.
          total: 300,
          platformFee: 30,
          sellerEarning: 220,
          refundedMinor: 5000,
          refundSettledMinor: null,
          refundOwedMinor: 0,
          refundStatus: "refunded",
          paymentWord: "Refund issued",
        }),
      ])
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("220.00"));
    expect(cellsOf()[REFUNDED]).toContain("50.00");
    // The row adds up: earning + refunded + fee is the order.
    expect(cellsOf()[2]).toContain("220.00");
    expect(cellsOf()[3]).toContain("30.00");
  });

  it("prints the figure the summary was priced from when the row carries the server's reading", async () => {
    // The row the endpoint priced from the fold: no cap column, and an `owedReading` the server
    // built from the snapshot it does not put on the wire. The cell read the column alone, so it
    // answered "No cap recorded" about a row the total above it had just added 90.00 for.
    http.get.mockResolvedValue(
      payload([
        row("fold", {
          refundedMinor: 0,
          refundSettledMinor: 0,
          refundOwedMinor: null,
          refundStatus: "manual",
          owedReading: { kind: "priced", owedMinor: 9000 },
        }),
      ]),
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    expect(cellsOf(0)[OWED]).toContain("90.00");
  });

  it("names an unpriceable debt and one the provider has not confirmed, instead of a dash", async () => {
    // A dash reads as "nothing here". A row nobody could price is not nothing - the badge
    // above the table counts it - and a row the provider has not answered for is not a debt
    // to send either. Each gets the word the rest of the screen uses.
    http.get.mockResolvedValue(
      payload([
        row("f", { refundedMinor: 0, refundSettledMinor: 0, refundOwedMinor: null, refundStatus: "manual" }),
        row("g", { refundedMinor: 0, refundSettledMinor: 0, refundOwedMinor: 50000, refundStatus: "unverified" }),
      ])
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    // "Not priced" read as a price for the refund rather than as the cap's absence. The
    // column owns the quantity, so it names it.
    expect(cellsOf(0)[OWED]).toBe("No cap recorded");
    expect(cellsOf(1)[OWED]).toBe("Waiting on provider");
  });

  it("does not let one row make two statements about the same money", async () => {
    // The defect this pins: a row printed "Refunded 150.00 EGP" under Refunded and a pill
    // reading "Refund amount not recorded" two columns over, because the pill was built from
    // the OWED reading and no cap had been recorded. A seller cannot reconcile "150 went back"
    // with "the amount is not recorded". One row, one quantity per statement: the Refunded
    // column says what went back, the Owed back column says nothing recorded what is still
    // owed, and the pill says the refund is still in the air - it does not speak about a figure.
    const order = {
      total: 500,
      refundedMinor: 15000,
      refundSettledMinor: 15000,
      refundOwedMinor: null,
      refundStatus: "manual",
    };
    http.get.mockResolvedValue(
      payload([row("x", { ...order, paymentWord: sellerPaymentWordOf({ ...order, status: "Paid" }) })]),
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("150.00"));

    const cells = cellsOf();
    expect(cells[REFUNDED]).toContain("150.00");
    expect(cells[OWED]).toBe("No cap recorded");
    // The Status cell carries the pill and, under it, the buyer's confirmation - a different fact
    // about a different thing, on its own line. This reads the pill: the case is about the row not
    // making two statements about one sum, and the receipt line says nothing about money.
    expect(cells[6]).toContain("Refund pending");
    expect(cells[6]).toContain("Buyer has not confirmed receipt");
    // And the words that contradicted the figure are gone from the row entirely.
    expect(cells.join(" ")).not.toContain("not recorded");
    expect(cells.join(" ")).not.toContain("Not priced");
  });

  it("keeps the local read for a row from a payload that carries no reading", async () => {
    // The fallback half of the cell: a row that arrives without `owedReading` is every row of an
    // older payload, and it must still be priced from its own column - and still say so when the
    // column cannot price it. Without this the fallback is a word in a comment.
    http.get.mockResolvedValue(
      payload([
        row("old-priced", { refundedMinor: 0, refundSettledMinor: 0, refundOwedMinor: 5000, refundStatus: "manual" }),
        row("old-unpriced", { refundedMinor: 0, refundSettledMinor: 0, refundOwedMinor: null, refundStatus: "manual" }),
      ]),
    );
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    expect(cellsOf(0)[OWED]).toContain("50.00");
    expect(cellsOf(1)[OWED]).toBe("No cap recorded");
  });

  it("renders both columns on every table, so the table does not reflow between pages", async () => {
    // A column that appears only when some row owes something vanishes as the seller pages
    // or filters, which reads as a bug. The heading is always there; a row with nothing
    // owed prints a dash under it.
    http.get.mockResolvedValue(payload([row("e", { refundedMinor: 50000, refundSettledMinor: 50000, refundOwedMinor: 0 })]));
    renderPage();
    await waitFor(() => expect(text()).toContain("450.00"));
    expect(text()).toContain("Owed back");
    expect(cellsOf()[REFUNDED]).toContain("500.00");
    expect(cellsOf()[OWED]).toBe("-");
  });
});

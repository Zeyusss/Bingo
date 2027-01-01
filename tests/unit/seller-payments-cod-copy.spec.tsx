/**
 * @jest-environment jsdom
 */
// What the Payments page says it counts.
//
// Row 17 of the merged audit says cash-on-delivery sales never appear here
// because the query forces status=Paid. The second half is true and the first is
// not: a COD order is created Pending and becomes Paid when the buyer confirms
// receipt or the lifecycle job confirms it 7 days after delivery
// (order-lifecycle.job.ts), so a cash sale does appear. What was missing is any
// word on the page saying so, which leaves a seller who has been paid in cash at
// the door looking at a page that does not show the order and cannot tell them why.
//
// Row 4502: that first sentence then said the money appears when the order is
// "confirmed collected", which names two moments that write no money at all. A
// confirmed cash order is Paid and earns nothing: the earning row is written by
// recordCashRemittance (wallet.ts), when the platform records that the courier
// handed the cash over - measured on a live order, Paid at the buyer's
// confirmation with no earning row, then a sale_earning at the remittance. So the
// copy names both moments: when the order appears, and when its money becomes
// available. These tests fail on the copy that named one.
//
// No marker is invented here: the page keeps counting confirmed payments and now
// says which ones those are.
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

// The header's sentence, and the fact row 4502 added to it: the order appears when
// it is confirmed received, and the money becomes available at the remittance. It
// names no route to Paid, so it is still not a list that could read as exhaustive.
const COD_RULE =
  "A cash-on-delivery order appears once it is confirmed received, and its money becomes available once we record that the courier has handed the cash over, which is not when the buyer confirms receipt.";

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the payments page states what it counts", () => {
  it("tells the seller when a cash sale shows up", async () => {
    http.get.mockResolvedValue({
      data: {
        orders: [],
        payments: [],
        pagination: { page: 1, limit: 10, total: 0, totalPages: 0, hasNext: false, hasPrev: false },
        summary: { totalRevenue: 0, totalPayments: 0, platformFeeTotal: 0, sellerEarnings: 0 },
      },
    });

    renderPage();

    await waitFor(() => {
      expect(document.body.textContent || "").toContain(COD_RULE);
      // The claim row 4502 removed, pinned in the negative: nothing on the page may
      // put the money at confirmation again. A sentence appended beside a substring
      // that is still there would otherwise pass every case above.
      expect(document.body.textContent || "").not.toContain("usually when the buyer confirms receipt");
      expect(document.body.textContent || "").not.toContain("confirmed collected");
    });
  });

  it("says the same thing where a seller with only unconfirmed cash orders lands", async () => {
    // No confirmed payment yet, and possibly cash in hand: the empty state is the
    // one screen that has to explain itself.
    http.get.mockResolvedValue({
      data: {
        orders: [],
        payments: [],
        pagination: { page: 1, limit: 10, total: 0, totalPages: 0, hasNext: false, hasPrev: false },
        summary: { totalRevenue: 0, totalPayments: 0, platformFeeTotal: 0, sellerEarnings: 0 },
      },
    });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("No confirmed payments yet");
      expect(text).toContain(
        "appears here once it is confirmed received, and its money becomes available once we record that the courier has handed the cash over, which is not when the buyer confirms receipt",
      );
    });
  });

  // A cash order reaches Paid by three routes, not two:
  //   - the buyer confirms receipt            orders.ts:2058-2063
  //   - an admin resolves a delivery dispute
  //     as delivered                          orders.ts:2126-2135
  //   - the lifecycle job, 7 days delivered   order-lifecycle.job.ts:684-717
  // (a stamped order an admin clears also completes as Paid,
  // controllers/order/reconciliation.ts:160-170, which is the card path's shape).
  // The copy must therefore read as a summary. This fails if someone later
  // "tidies" the sentence into a closed list of two, which would be an
  // incomplete claim on the one page whose whole subject is a claim that was
  // incomplete.
  // A waived commission is a recorded zero on a card order, and the page must
  // print it as a number rather than calling it a cash sale. The zero is read
  // from the payment method now, not from the fee.
  it("prints a waived commission on a card order as a number, not as cash", async () => {
    http.get.mockResolvedValue({
      data: {
        payments: [
          {
            id: "order-1",
            status: "Paid",
            createdAt: "2026-12-01T10:00:00.000Z",
            total: 1000,
            paymentMethod: "Credit Card",
            platformFee: 0,
            sellerEarning: 1000,
            feeRecorded: true,
            user: { name: "Buyer" },
          },
        ],
        pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasNext: false, hasPrev: false },
        summary: {
          totalRevenue: 1000,
          grossRevenue: 1000,
          refundsTotal: 0,
          totalPayments: 1,
          platformFeeTotal: 0,
          sellerEarnings: 1000,
          unrecordedFeePayments: 0,
          atRiskTotal: 0,
          owedTotal: 0,
        },
      },
    });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).not.toContain("None (cash)");
      expect(text).not.toContain("Not recorded");
      expect(text).toContain("0.00");
    });
  });

  it("names both moments, and stays a summary rather than a closed list of routes", async () => {
    http.get.mockResolvedValue({
      data: {
        orders: [],
        payments: [],
        pagination: { page: 1, limit: 10, total: 0, totalPages: 0, hasNext: false, hasPrev: false },
        summary: { totalRevenue: 0, totalPayments: 0, platformFeeTotal: 0, sellerEarnings: 0 },
      },
    });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      // Both moments, because they are two different facts: the order appears when it is
      // confirmed received, and the money becomes available at the remittance. Row 4502 was
      // the second one missing.
      expect(text).toContain("once it is confirmed received");
      expect(text).toContain("becomes available once we record that the courier has handed the cash over");
      // Not "the buyer confirms receipt, or 7 days after delivery" as a closed
      // list: the dispute route would be missing from it.
      expect(text).not.toContain("receipt, or 7 days after delivery.");
    });
  });
});

// The other half of row 17: the page's query. It filters on status and on
// nothing else, so a cash order that reached Paid - which is what the buyer's
// confirmation and the 7-day lifecycle job write (orders.ts:2007-2008,
// order-lifecycle.job.ts:681, from the Pending row checkout.ts:182 creates) - is
// in the list. That is why the copy above explains a timing rather than a
// missing payment method: there is no payment-method filter to remove.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    // The seller list's shop-scope read: orders keyed two ways. Nothing string-keyed here.
    orders: { findMany: jest.fn(), count: jest.fn(), aggregateRaw: jest.fn(async () => []) },
  },
}));

describe("the payments query does not exclude cash orders", () => {
  it("filters on status=Paid and never on the payment method", async () => {
    const prisma = require("@packages/libs/prisma").default;
    prisma.shops.findUnique.mockResolvedValue({ id: "shop-1" });
    prisma.orders.findMany.mockResolvedValue([]);
    prisma.orders.count.mockResolvedValue(0);

    const { getSellerOrders } = require("../../apps/order-service/src/controllers/order/orders");
    const res: any = { status: jest.fn(() => res), json: jest.fn() };
    await getSellerOrders(
      { seller: { id: "seller-1" }, query: { page: "1", limit: "10", status: "Paid" } },
      res,
      jest.fn(),
    );

    const where = prisma.orders.findMany.mock.calls.at(-1)?.[0]?.where;
    expect(where.status).toBe("Paid");
    expect(where).not.toHaveProperty("paymentMethod");
  });
});

/**
 * @jest-environment jsdom
 */
// The admin Payments page's two money columns on screen.
//
// Row 408. The page computed "Seller Earning" and "Admin Fee" itself, from
// `total`, for every order the list returned - and the list returns every order
// that is not soft-deleted. So an unpaid checkout, an abandoned cart and a
// refunded order each printed a fee and a seller share, on the screen where an
// operator reads a figure as revenue.
//
// The page now prints what the server answers and says in words where there is no
// number: "Not paid" when no money was taken, "Not recorded" when money was taken
// but no fee was ever recorded, and "refund pending" beside the figures while a
// committed refund has not settled.
import React from "react";
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

import PaymentsPage from "../../apps/admin-ui/src/app/dashboard/payments/page";

const row = (id: string, extra: Record<string, any>) => ({
  id: `00000000000000000000${id}`,
  status: "Paid",
  total: 1000,
  paymentMethod: "Credit Card",
  createdAt: "2026-12-01T10:00:00.000Z",
  shop: { name: "Shop" },
  user: { name: "Buyer" },
  platformFee: 100,
  sellerEarning: 900,
  tookMoney: true,
  feeRecorded: true,
  refundReserved: false,
  ...extra,
});

const payload = (rows: any[]) => ({
  data: { orders: rows, currentPage: 1, totalPages: 1, total: rows.length },
});

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(PaymentsPage)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("admin payments money columns", () => {
  it("prints no fee and no seller share for an order that took no money", async () => {
    getMock.mockResolvedValue(
      payload([
        row("a1", {
          status: "pending_payment",
          platformFee: null,
          sellerEarning: null,
          tookMoney: false,
          feeRecorded: false,
        }),
      ]),
    );

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      // The old page printed 100.00 and 900.00 on this row: a fee and a seller
      // share for a checkout nobody paid for.
      expect(text).not.toContain("900.00");
      expect(text).not.toContain("100.00");
      expect(text).toContain("Not paid");
    });
  });

  it("prints the server's net figures, not a fee recomputed from the total", async () => {
    // A refunded order the server answers 0 / 0 for, and a partial one at 60 / 540.
    getMock.mockResolvedValue(
      payload([
        row("a2", { refundStatus: "refunded", platformFee: 0, sellerEarning: 0 }),
        row("a3", { refundStatus: "refunded", platformFee: 60, sellerEarning: 540 }),
      ]),
    );

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("540.00");
      expect(text).toContain("60.00");
      // What the page would have computed from total = 1000 on both rows.
      expect(text).not.toContain("900.00");
      expect(text).not.toContain("100.00");
    });
  });

  it("still says a collected cash order carries no fee", async () => {
    getMock.mockResolvedValue(
      payload([row("a4", { paymentMethod: "Cash on Delivery", platformFee: 0, sellerEarning: 1000 })]),
    );

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("None (cash)");
      expect(text).toContain("1,000.00");
    });
  });

  it("says the fee is not recorded when money was taken but no fee was", async () => {
    // A card order whose platformFeeMinor was never written. The server answers
    // tookMoney true, feeRecorded false, and both figures null. 0.00 would claim
    // the platform took nothing; "None (cash)" would claim it was paid at the door.
    getMock.mockResolvedValue(
      payload([
        row("a5", {
          platformFee: null,
          sellerEarning: null,
          tookMoney: true,
          feeRecorded: false,
        }),
      ]),
    );

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Not recorded");
      expect(text).not.toContain("None (cash)");
      expect(text).not.toContain("Not paid");
    });
  });

  it("says a committed refund is pending beside the figures it has not moved", async () => {
    // The reservation rule keeps the figures at full value - the money has not
    // moved yet - and this is the screen someone reconciles against Stripe, so
    // the row says the refund is on its way back.
    getMock.mockResolvedValue(
      payload([row("a6", { refundStatus: "pending", refundReserved: true })]),
    );

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("900.00");
      expect(text).toContain("100.00");
      expect(text).toContain("refund pending");
    });
  });

  it("says a row could not be priced rather than that it was not paid", async () => {
    // The unpriced row the handler now returns carries `tookMoney: null`, and the
    // page's money cells test `!tookMoney` for "Not paid". Both cells check
    // `unpriced` first, so the row reads "Could not be priced" - but nothing pinned
    // that order, and swapping the two branches would print a claim about money
    // nobody could read with every existing case still green.
    getMock.mockResolvedValue(
      payload([
        row("a7", {
          unpriced: true,
          unpricedStep: "the money figures",
          platformFee: null,
          sellerEarning: null,
          tookMoney: null,
          feeRecorded: null,
          paymentWord: null,
        }),
      ]),
    );

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Could not be priced");
      expect(text).not.toContain("Not paid");
    });
  });
});

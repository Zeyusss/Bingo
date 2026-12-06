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
// The page now prints what the server answers and says "Not paid" where there is
// no answer. This renders it against a server that sends both shapes.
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
      payload([row("a1", { status: "pending_payment", platformFee: null, sellerEarning: null })]),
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
});

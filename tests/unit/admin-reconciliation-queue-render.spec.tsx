/**
 * @jest-environment jsdom
 */
// The reconciliation queue screen, rendered.
//
// The five things an admin scanning twenty rows got wrong were all things the
// screen said, so they are asserted on the rendered output rather than on the
// source: the action's label, the order reference being a way to reach the order,
// the default reason not filling a column, the payment method in words, and an
// empty queue not drawn as a table with a pager.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { DEFAULT_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: 487,
  paymentMethod: "card",
  needsReconciliationAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  createdAt: new Date().toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

const respondWith = (orders: any[], total = orders.length) =>
  http.get.mockResolvedValue({
    data: {
      success: true,
      orders,
      total,
      totalPages: Math.max(1, Math.ceil(total / 20)),
    },
  });

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the reconciliation queue screen", () => {
  it("labels the action as completing the order, not clearing it", async () => {
    respondWith([row()]);
    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(screen.getByText("Complete order")).toBeTruthy(),
    );
    // "Clear" read as dismiss or acknowledge on a control that completes an order.
    expect(screen.queryByText("Clear")).toBeNull();
  });

  it("makes the order reference a way to reach the order", async () => {
    respondWith([row()]);
    render(<ReconciliationQueuePage />);

    const link = await waitFor(() =>
      screen.getByRole("link", { name: row().id.slice(-6) }),
    );
    expect(link.getAttribute("href")).toBe("/order/ord_01HZX9ABCDEFGH");
  });

  it("does not print the default reason on every row, and prints a row's own", async () => {
    respondWith([
      row(),
      row({
        id: "ord_01HZX9SECOND1",
        reconciliationReason: "Buyer asked us to hold the units.",
      }),
    ]);
    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(
        screen.getByText("Buyer asked us to hold the units."),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(DEFAULT_RECONCILIATION_REASON)).toBeNull();
    // The default explanation is still on the page, in the header copy.
    expect(screen.getByText(/A payment landed on these orders/)).toBeTruthy();
  });

  it("prints the payment method in words", async () => {
    respondWith([
      row(),
      row({ id: "ord_01HZX9CASH22", paymentMethod: "cash" }),
      row({ id: "ord_01HZX9COD333", paymentMethod: "Cash on Delivery" }),
    ]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Card")).toBeTruthy());
    // Both spellings of cash, one label.
    expect(screen.getAllByText("Cash on delivery")).toHaveLength(2);
    expect(screen.queryByText("card")).toBeNull();
    expect(screen.queryByText("cash")).toBeNull();
  });

  it("does not wrap the action label, and keeps the waiting column in one convention", async () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    respondWith([
      row({ id: "ord_01HZX9RECENT", needsReconciliationAt: hoursAgo(7) }),
      row({ id: "ord_01HZX9OLDONE", needsReconciliationAt: hoursAgo(24 * 3) }),
    ]);
    render(<ReconciliationQueuePage />);

    const button = await waitFor(() => screen.getAllByRole("button", { name: /Complete order/ })[0]);
    // The label wrapped onto two lines in every row at 1440, which made each row
    // taller and read as "Complete / order".
    expect(button.className).toContain("whitespace-nowrap");
    expect(screen.getByText("7h")).toBeTruthy();
    expect(screen.getByText("3d")).toBeTruthy();
    // No mixed units left in the column.
    expect(screen.queryByText("7 h")).toBeNull();
    expect(screen.queryByText("3 days")).toBeNull();
  });

  it("draws an empty queue as a sentence, without a table or a pager", async () => {
    respondWith([]);
    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(
        screen.getByText("Nothing is waiting for a decision."),
      ).toBeTruthy(),
    );
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText(/Page 1 of/)).toBeNull();
    expect(screen.queryByText("Order")).toBeNull();
  });
});

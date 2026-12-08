/**
 * @jest-environment jsdom
 */
// The row where the lost-chargeback close cancels a queued refund, on the rendered screen.
//
// The route ends the queued refund on that row, and until this change the screen offered
// the same control, under the same label, as the row where nothing is cancelled. The
// assertions are on the document: the label says what will happen, the sentence under it
// uses the same word, and the row where nothing is cancelled keeps the wording it had.
//
// With the label change reverted the first case fails on the missing text; with the note
// change reverted the second fails on "abandoned" being back in the sentence.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: 487,
  paymentMethod: "card",
  needsReconciliationAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  createdAt: new Date().toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

const respondWith = (orders: any[]) =>
  http.get.mockResolvedValue({
    data: { success: true, orders, total: orders.length, totalPages: 1 },
  });

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("offers the pending row a label that names the refund it will cancel", async () => {
  respondWith([row({ id: "ord_01HZX9PENDNG", refundStatus: "pending" })]);
  render(<ReconciliationQueuePage />);

  const control = await waitFor(() =>
    screen.getByRole("button", { name: "Record loss, cancel refund" })
  );
  expect(control).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Record chargeback loss" })).toBeNull();
});

it("says cancelled in the sentence under that control, and nowhere says abandoned", async () => {
  respondWith([row({ id: "ord_01HZX9PENDNG", refundStatus: "pending" })]);
  render(<ReconciliationQueuePage />);

  await waitFor(() =>
    screen.getByRole("button", { name: "Record loss, cancel refund" })
  );
  expect(screen.getByText(/the queued refund is cancelled/)).toBeTruthy();
  expect(screen.queryByText(/abandoned/)).toBeNull();
});

it("keeps the wording it had on a row where no refund is cancelled", async () => {
  respondWith([
    row({ id: "ord_01HZX9DISPUT", status: "Paid", refundStatus: "disputed" }),
  ]);
  render(<ReconciliationQueuePage />);

  await waitFor(() =>
    screen.getByRole("button", { name: "Record chargeback loss" })
  );
  expect(screen.queryByText(/cancelled/)).toBeNull();
  expect(screen.getByText(/the order keeps its status, its stock and its refunded amount/)).toBeTruthy();
});

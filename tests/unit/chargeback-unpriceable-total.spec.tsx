/**
 * @jest-environment jsdom
 */
// A lost chargeback on an order whose total cannot be read.
//
// The panel's cap is `amount > orderTotalMinor(row.total)`, and with an unpriceable total every such
// comparison is false - so the "more than the order charged" refusal is skipped, the echo under the
// field promises the figure will be recorded, and the figure is sent to the route. The screen refuses
// in the same slot the cap refusal uses, before the send, which is the half that matters: this is the
// one action on the screen that nothing can undo.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9CHARGE",
  status: "Paid",
  total: 487,
  paymentMethod: "card",
  refundStatus: "disputed",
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

const openPanel = async () => {
  render(<ReconciliationQueuePage />);
  const control = await waitFor(() => screen.getByRole("button", { name: "Record chargeback loss" }));
  fireEvent.click(control);
  return screen.getByRole("dialog");
};

it("refuses on screen when the order's total cannot be read, and says why", async () => {
  respondWith([row({ total: Number.POSITIVE_INFINITY })]);
  const panel = await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "100" } });

  await waitFor(() => expect(panel.textContent).toContain("total cannot be read"));
  // The echo under the field must not promise a figure it will refuse, and the cap sentence must not
  // claim the figure is over a total nobody can read.
  expect(panel.textContent).not.toContain("This figure is what will be recorded");
  expect(panel.textContent).not.toContain("more than the order charged");
});

it("sends nothing for that figure, whatever else is filled in", async () => {
  respondWith([row({ total: Number.POSITIVE_INFINITY })]);
  await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "100" } });
  fireEvent.change(screen.getByLabelText("Why is this order being closed as a lost chargeback?"), {
    target: { value: "Bank confirmed the chargeback." },
  });
  fireEvent.click(screen.getByRole("button", { name: /Record the loss/ }));

  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("total cannot be read"));
  expect(http.post).not.toHaveBeenCalled();
});

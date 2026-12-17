/**
 * @jest-environment jsdom
 */
// Row 1077: a chargeback loss is written from a control with no review.
//
// The loss is the one action on this screen that nothing can undo, and it used to be
// collected by two window.prompt dialogs - an amount in the first, a reason in the
// second, with neither the order nor the shop in front of the person typing. What is
// asserted here is the confirmation that replaced them: the amount, the order reference
// and the shop are on screen before the button, the amount stays editable at the
// confirm, and cancelling sends nothing.
//
// The assertion that carries the behaviour is the first one: the panel prints the
// amount typed, the order reference and the shop, and no request has been sent at that
// point. With the two prompts put back it fails - there is no dialog to read the three
// facts off, and the row's button opens a prompt instead.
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

const openPanel = async () => {
  render(<ReconciliationQueuePage />);
  const control = await waitFor(() =>
    screen.getByRole("button", { name: "Record chargeback loss" })
  );
  fireEvent.click(control);
  return screen.getByRole("dialog");
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("prints the amount typed, the order reference and the shop before anything is sent", async () => {
  respondWith([row()]);
  const panel = await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), {
    target: { value: "487" },
  });

  // The three facts the decision names, on screen, inside the one panel that sends.
  expect(panel.textContent).toContain("487");
  expect(panel.textContent).toContain("CHARGE");
  expect(panel.textContent).toContain("ord_01HZX9CHARGE");
  expect(panel.textContent).toContain("Cairo Bazaar");
  // Read back before the button, not after it.
  expect(screen.getByRole("button", { name: "Record the loss" })).toBeTruthy();
  expect(http.post).not.toHaveBeenCalled();
});

it("wears a neutral focus ring on both fields, not the colour of the destructive button", async () => {
  // Red is already the colour of the action this panel exists for - "Record the loss" is the
  // destructive button, and the field's own border and helper text are neutral. A red focus
  // ring on a field holding a figure the panel would accept made the colour mean two things
  // at once, and the one an operator met first was "this figure is refused".
  respondWith([row()]);
  await openPanel();

  const amount = screen.getByLabelText("Amount the bank took (EGP)");
  const reason = screen.getByLabelText(/Why is this order being closed/);
  for (const field of [amount, reason]) {
    expect(field.className).toContain("focus:ring-blue-500");
    expect(field.className).not.toContain("focus:ring-red-500");
  }
});

it("cancelling sends nothing and closes the panel", async () => {
  respondWith([row()]);
  await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), {
    target: { value: "487" },
  });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), {
    target: { value: "bank decided for the buyer" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Cancel, send nothing" }));

  expect(screen.queryByRole("dialog")).toBeNull();
  expect(http.post).not.toHaveBeenCalled();
});

it("refuses an amount of zero and keeps the panel open with nothing sent", async () => {
  respondWith([row()]);
  await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "0" } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), {
    target: { value: "bank decided for the buyer" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

  await waitFor(() =>
    expect(screen.getByText(/required, in EGP, as a number above zero/)).toBeTruthy()
  );
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(http.post).not.toHaveBeenCalled();
});

it("refuses an empty amount and keeps the panel open with nothing sent", async () => {
  respondWith([row()]);
  await openPanel();

  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), {
    target: { value: "bank decided for the buyer" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

  await waitFor(() =>
    expect(screen.getByText(/required, in EGP, as a number above zero/)).toBeTruthy()
  );
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(http.post).not.toHaveBeenCalled();
});

it("refuses an empty reason and keeps the panel open with nothing sent", async () => {
  respondWith([row()]);
  await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "487" } });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

  await waitFor(() =>
    expect(screen.getByText(/A reason is required: the route records it against the order/)).toBeTruthy()
  );
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(http.post).not.toHaveBeenCalled();
});

it("refuses a figure above the order and sends only the corrected one", async () => {
  respondWith([row()]);
  http.post.mockResolvedValue({ data: { success: true, message: "Recorded." } });
  await openPanel();

  const amount = screen.getByLabelText("Amount the bank took (EGP)");
  const reason = screen.getByLabelText(/Why is this order being closed/);
  fireEvent.change(amount, { target: { value: "5000" } });
  fireEvent.change(reason, { target: { value: "bank decided for the buyer" } });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

  await waitFor(() =>
    expect(screen.getByText(/more than the order charged \(487.00 EGP\)/)).toBeTruthy()
  );
  expect(http.post).not.toHaveBeenCalled();

  // The correction happens in the panel, with what was typed still in the fields.
  expect((amount as HTMLInputElement).value).toBe("5000");
  fireEvent.change(amount, { target: { value: "487" } });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

  await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
  expect(http.post.mock.calls[0][0]).toBe("/order/api/admin-close-lost-chargeback/ord_01HZX9CHARGE");
  expect(http.post.mock.calls[0][1]).toEqual({
    amountMinor: 48700,
    reason: "bank decided for the buyer",
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

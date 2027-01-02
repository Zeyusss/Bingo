/**
 * @jest-environment jsdom
 */
// Row 3445: a row with no total was priced at zero, so the cap refusal compared the operator's
// figure against nothing and named a number the row does not have.
//
// `orderTotalMinor` was `Math.round(Number(total ?? 0) * 100)`. A null total became 0, and 0 is
// finite, so it walked past the guard written for an unpriceable total and reached the comparison
// with a cap of zero. Typing 1000 on such a row refused with "That is more than the order charged
// (—), so it cannot be this order's loss. Nothing was sent." - right about the outcome, false
// about the reason, where the false half is a number. The operator could not record a loss on that
// row at all.
//
// The first case is the defect's own state: a null total must reach the sentence that says the
// total cannot be read, not the sentence that says the figure exceeds it. The second case is the
// ordinary path, kept here so that a fix which sends every figure to the refusal reds this file
// instead of passing it.
import { chargebackPanelAmountSentence } from "@packages/utils/chargeback-close-copy";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

const UNPRICEABLE =
  "This order's total cannot be read, so there is no cap to check the figure against. Nothing was sent; the order's total has to be fixed first.";

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABSENT",
  status: "Paid",
  total: null,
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

const typeFigure = (value: string) => {
  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), {
    target: { value: "bank decided for the buyer" },
  });
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("sends an absent total to the 'cannot be read' refusal, not to a cap of zero", async () => {
  respondWith([row({ total: null })]);
  await openPanel();

  typeFigure("1000");

  // The live slot above the order total, before the click: it is the sentence for a total that
  // cannot be priced, and it is not the cap sentence naming a dash.
  const slot = document.getElementById("chargeback-amount-recorded") as HTMLElement;
  expect(slot.textContent).toBe(UNPRICEABLE);
  expect(slot.textContent).not.toMatch(/more than the order charged/);

  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(UNPRICEABLE));
  // Nothing was sent: the refusal is the point, and it is a refusal on this row rather than a
  // figure recorded against a total nobody read.
  expect(http.post).not.toHaveBeenCalled();
});

it("still compares a real total against its own figure", async () => {
  // The ordinary path, on the same harness: a row with a total prices the figure against that
  // total, and a figure under it is echoed as what the bank took, with the record named as the
  // shop's loss rather than as the typed figure.
  respondWith([row({ total: 487 })]);
  await openPanel();

  typeFigure("486.9");
  await waitFor(() =>
    expect(screen.getByText(chargebackPanelAmountSentence("486.90"))).toBeTruthy(),
  );

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "9000" } });
  const slot = document.getElementById("chargeback-amount-recorded") as HTMLElement;
  expect(slot.textContent).toBe(
    "That is more than the order charged (487.00 EGP), so it cannot be this order's loss. Nothing was sent."
  );

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "487" } });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));
  await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
  expect(http.post.mock.calls[0][1]).toEqual({ amountMinor: 48700, reason: "bank decided for the buyer" });
});

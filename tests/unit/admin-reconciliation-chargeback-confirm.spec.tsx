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
import { chargebackPanelAmountSentence } from "@packages/utils/chargeback-close-copy";
import { render, screen, cleanup, waitFor, fireEvent, act } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";
import { CHARGEBACK_AMOUNT_HINT, CHARGEBACK_AMOUNT_SHAPE } from "../../apps/admin-ui/src/utils/chargeback-amount";

import { readFileSync } from "fs";
import { join } from "path";
const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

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
    expect(String(field.className).split(/\s+/)).toContain("focus:ring-blue-500");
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

it("refuses a figure with a third decimal instead of rounding it into a different number", async () => {
  // "487.999" used to be rounded to the nearest piastre and recorded as 488.00: a figure the
  // operator never typed, written to the order with nothing on the screen saying it had
  // changed. The field takes a shape, not a number, so the direction of the rounding stops
  // mattering.
  respondWith([row()]);
  await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "487.999" } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), { target: { value: "bank decided" } });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/at most two decimal places/i));
  expect(http.post).not.toHaveBeenCalled();
});

it("refuses a comma-grouped figure rather than reading its digits as the amount", async () => {
  // "1,2,3" used to record 123. Stripping separators turned three numbers into one.
  respondWith([row()]);
  await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "1,2,3" } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), { target: { value: "bank decided" } });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/at most two decimal places/i));
  expect(http.post).not.toHaveBeenCalled();
});

it("echoes the figure it will record, and sends exactly that many minor units", async () => {
  // The echo and the recorded value are the same computation, and this is the case that reds
  // if they ever part: the assertion is on the integer the route receives, not on a string.
  respondWith([row()]);
  await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "486.9" } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), { target: { value: "bank decided" } });
  await waitFor(() =>
    expect(screen.getByText(/This is what the bank took: 486\.90 EGP\./)).toBeTruthy(),
  );

  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));
  await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
  expect(http.post.mock.calls[0][1]).toEqual({ amountMinor: 48690, reason: "bank decided" });
});

it("states the refusal in the echo's own slot above the order total, rather than going quiet", async () => {
  // The panel refuses a figure above what the order charged at the cap check. The slot used to
  // vanish there, which told the operator nothing: they watched the confirmation disappear and
  // learned why only by pressing the button. The refusal now arrives in the same place.
  respondWith([row()]);
  await openPanel();

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "9000" } });
  const slot = document.getElementById("chargeback-amount-recorded") as HTMLElement;
  // The same sentence the submit raises, said before the click: one string, so the live warning
  // and the submitted refusal cannot describe different outcomes.
  const liveCap = slot.textContent;
  expect(liveCap).toMatch(/^That is more than the order charged \(487\.00 EGP\), so it cannot be this order's loss\. Nothing was sent\.$/);
  expect(liveCap).not.toMatch(/This figure is what will be recorded/);

  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), { target: { value: "bank decided" } });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/more than the order charged/i));
  // Live and submitted are the same words, not two descriptions of one refusal.
  expect(screen.getByRole("alert").textContent).toBe(liveCap);
  expect(http.post).not.toHaveBeenCalled();
});

it("clears a refusal when the figure changes, so the red sentence and the echo never share the panel", async () => {
  respondWith([row()]);
  await openPanel();

  const amount = screen.getByLabelText("Amount the bank took (EGP)");
  fireEvent.change(amount, { target: { value: "" } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), { target: { value: "bank decided" } });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/at most two decimal places/i));

  fireEvent.change(amount, { target: { value: "487" } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/This is what the bank took: 487\.00 EGP\./)).toBeTruthy();
});

it("keeps the described-by target present at every figure, so a description is never promised and absent", async () => {
  // The slot is the amount field's description. When it appeared and disappeared with the
  // figure, a screen reader got silence where a description had been promised - worse than
  // having no description at all.
  respondWith([row()]);
  await openPanel();

  const amount = screen.getByLabelText("Amount the bank took (EGP)");
  expect(amount.getAttribute("aria-describedby")).toContain("chargeback-amount-recorded");
  expect(document.getElementById("chargeback-amount-recorded")).toBeTruthy();
  expect(screen.getByText(/Nothing recorded yet/)).toBeTruthy();

  fireEvent.change(amount, { target: { value: "487" } });
  expect(screen.getByText(/This is what the bank took: 487\.00 EGP\./)).toBeTruthy();

  fireEvent.change(amount, { target: { value: "" } });
  expect(document.getElementById("chargeback-amount-recorded")).toBeTruthy();
});

it("announces the settled figure, not every prefix of it", async () => {
  // A live region on the visible line read 487.99 as five figures. The visible line stays
  // immediate; the announcement follows half a second after the typing stops.
  jest.useFakeTimers();
  try {
    respondWith([row()]);
    render(<ReconciliationQueuePage />);
    const control = await screen.findByRole("button", { name: "Record chargeback loss" });
    fireEvent.click(control);
    const amount = screen.getByLabelText("Amount the bank took (EGP)");
    const live = document.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(live).toBeTruthy();

    for (const value of ["4", "48", "487"]) {
      fireEvent.change(amount, { target: { value } });
      act(() => {
        jest.advanceTimersByTime(100);
      });
    }
    // Nothing announced mid-typing: the region is still empty while the prefix changes.
    expect(live.textContent).toBe("");

    act(() => {
      jest.advanceTimersByTime(600);
    });
    expect(live.textContent).toBe(chargebackPanelAmountSentence("487.00"));
  } finally {
    jest.useRealTimers();
  }
});

it("draws the field's hint and the refusal from one phrase, not two that happen to match", async () => {
  // The hint under the field and the sentence a refused figure gets described the same shape in
  // two hand-written literals. They agreed; nothing made them. Both now render
  // CHARGEBACK_AMOUNT_HINT, and this is the case that would red if either went its own way.
  respondWith([row()]);
  await openPanel();

  const hint = document.getElementById("chargeback-amount-why") as HTMLElement;
  expect(hint.textContent).toContain(CHARGEBACK_AMOUNT_HINT);

  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "1,2,3" } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), { target: { value: "bank decided" } });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(CHARGEBACK_AMOUNT_SHAPE));
  expect(screen.getByRole("alert").textContent).toContain(CHARGEBACK_AMOUNT_HINT);

  // Text that happens to match is not the same as one source: a second hand-written copy of the
  // phrase renders the identical sentence and would pass everything above. So the phrase must
  // appear once in the code, in the util, and both renderers must name the identifier.
  const util = read("apps/admin-ui/src/utils/chargeback-amount.ts");
  const page = read("apps/admin-ui/src/app/dashboard/reconciliation/page.tsx");
  const phrase = "digits with at most two decimal places";
  expect(util.match(new RegExp(phrase, "g")) ?? []).toHaveLength(1);
  expect(page).not.toContain(phrase);
  expect(page).toContain("{CHARGEBACK_AMOUNT_HINT}");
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
    expect(screen.getByRole("alert").textContent).toMatch(/at most two decimal places/i)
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
    expect(screen.getByRole("alert").textContent).toMatch(/at most two decimal places/i)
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
    expect(screen.getByRole("alert").textContent).toMatch(/more than the order charged \(487\.00 EGP\)/)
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

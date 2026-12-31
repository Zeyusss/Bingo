/**
 * @jest-environment jsdom
 */
// The step the close's refusal asks for, on the screen where the refusal happens.
//
// A row whose queued refund is larger than the bank's figure cannot be closed: recording the loss
// cancels the whole refund and leaves the remainder owed with nothing on the order saying so. The
// route for that step exists, and a route with no control is work nobody can reach - so this case
// drives the panel: the reduction is offered, the loss button waits, and pressing the reduction
// sends the figure the person typed to the reduction route and not to the close.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

// A row whose queued refund is larger than the bank's figure: 400.00 queued, nothing back yet.
const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9REDUCE",
  status: "Paid",
  total: 487,
  paymentMethod: "card",
  refundStatus: "pending",
  refundOwedMinor: 40000,
  refundedMinor: 0,
  refundSettledMinor: 0,
  chargebackDisputeId: "dp_1",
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
  // The row's own control: a pending refund makes the label "Record loss, cancel refund", because
  // that is what pressing it does on this row until the figure is brought down.
  const control = await waitFor(() =>
    screen.getByRole("button", { name: /Record (chargeback loss|loss, cancel refund)/ })
  );
  fireEvent.click(control);
  return screen.getByRole("dialog");
};

const typeFigure = (value: string, reason = "Stripe shows the dispute lost for 300.00") => {
  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), { target: { value: reason } });
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("offers the reduction and holds the loss until the two figures agree", async () => {
  respondWith([row()]);
  const panel = await openPanel();
  typeFigure("300");

  const reduce = await waitFor(() =>
    screen.getByRole("button", { name: /Bring the refund down to 300\.00 EGP/ })
  );
  expect(reduce).toBeTruthy();
  // The loss is still on screen, and it says why it will not act. It is `aria-disabled` rather than
  // `disabled` on purpose: a disabled button is out of the tab order, so a reader tabbing the panel
  // would never land on it and never hear the reason - and the render that found this found the
  // buttons below the fold on a phone at the same time.
  const loss = screen.getByRole("button", { name: "Record the loss" }) as HTMLButtonElement;
  expect(loss.getAttribute("aria-disabled")).toBe("true");
  expect(loss.disabled).toBe(false);
  const why = loss.getAttribute("aria-describedby");
  expect(why).toBe("chargeback-reduce-why");
  expect(document.getElementById("chargeback-reduce-why")?.textContent).toContain("400.00");
  // And the panel says why, with both figures, before the click rather than after it - in the active
  // voice, because the step it describes is now the reader's: "you record the loss once it has been
  // paid", not "the loss is recorded after that".
  expect(panel.textContent).toContain("400.00");
  expect(panel.textContent).toContain("300.00");
  expect(panel.textContent).toMatch(/would cancel that whole refund/i);
  expect(panel.textContent).toContain("you record the loss once it has been paid");
});

it("answers the reason when the reachable loss is pressed before the figures agree", async () => {
  // A control that is reachable and does nothing is worse than one that is out of the tab order, so
  // the refusal lives in the handler as well as on the attribute.
  respondWith([row()]);
  await openPanel();
  typeFigure("300");

  fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Record the loss" })));

  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/bring the refund down first/i));
  expect(http.post).not.toHaveBeenCalled();
});

it("does not offer the reduction on a refund a case holds, and says where the figure is decided", async () => {
  // The case prices its hand refund from its own decision amount, and the order-level settle route
  // refuses a `manual_pending` row outright - so a reduction here would move what the close releases
  // and leave the decision amount recorded as refunded money that never went back. The control is not
  // offered, and the panel says where the figure is decided rather than leaving a dimmed button.
  respondWith([row({ refundStatus: "manual_pending", openCaseId: "case_1" })]);
  await openPanel();
  // Nothing typed. The sentence exists to say why the reduction is absent, so it has to be there
  // for the person who has typed nothing - and it measured 19px below the bottom of a 390x844
  // viewport when it sat at the end of the body, which is where a sentence nobody scrolls to lives.
  await waitFor(() => expect(document.getElementById("chargeback-reduce-why")).toBeTruthy());
  expect(screen.queryByRole("button", { name: /Bring the refund down/ })).toBeNull();
  typeFigure("300");

  await waitFor(() => expect(document.getElementById("chargeback-reduce-why")).toBeTruthy());
  expect(screen.queryByRole("button", { name: /Bring the refund down/ })).toBeNull();
  const why = document.getElementById("chargeback-reduce-why")?.textContent ?? "";
  expect(why).toContain("reopen the case and decide the smaller figure");
  // The loss is still the action on this row: the close handles the reservation arm, and the panel
  // must not leave the person with no way forward.
  const loss = screen.getByRole("button", { name: "Record the loss" }) as HTMLButtonElement;
  expect(loss.getAttribute("aria-disabled")).toBe("false");
});

it("sends the typed figure to the reduction route, not to the close", async () => {
  respondWith([row()]);
  http.post.mockResolvedValue({ data: { success: true, message: "The queued refund is now 300.00." } });
  await openPanel();
  typeFigure("300");

  fireEvent.click(await waitFor(() => screen.getByRole("button", { name: /Bring the refund down/ })));

  await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
  const [url, body] = http.post.mock.calls[0];
  expect(url).toBe("/order/api/admin-reduce-refund-to-bank-figure/ord_01HZX9REDUCE");
  expect(body).toEqual({ amountMinor: 30000, reason: "Stripe shows the dispute lost for 300.00" });
  // The panel closes on a recorded reduction, and the route's own words are what the screen says.
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.body.textContent).toContain("The queued refund is now 300.00.");
});

it("leaves the loss alone when the figure agrees with the queue", async () => {
  respondWith([row()]);
  await openPanel();
  typeFigure("400");

  // Nothing to bring down, so no reduction is offered and the loss is the action.
  expect(screen.queryByRole("button", { name: /Bring the refund down/ })).toBeNull();
  const loss = screen.getByRole("button", { name: "Record the loss" }) as HTMLButtonElement;
  expect(loss.disabled).toBe(false);
});

it("says why the reduction is absent on a disputed refund, with no figure typed", async () => {
  // The sweep's own arithmetic gives a disputed row a queued figure of zero, so a sentence gated on
  // a typed figure below it could never render on the arm it names first. It reads the status.
  respondWith([row({ refundStatus: "disputed", refundOwedMinor: 0 })]);
  await openPanel();

  await waitFor(() => expect(document.getElementById("chargeback-reduce-why")).toBeTruthy());
  const why = document.getElementById("chargeback-reduce-why")?.textContent ?? "";
  expect(why).toContain("A disputed refund is the bank's");
  expect(why).toContain("The loss can still be recorded here.");
  // And the loss is the action that is left, reachable and described by that sentence.
  const loss = screen.getByRole("button", { name: "Record the loss" }) as HTMLButtonElement;
  expect(loss.getAttribute("aria-disabled")).toBe("false");
  expect(loss.getAttribute("aria-describedby")).toBe("chargeback-reduce-why");
  expect(screen.queryByRole("button", { name: /Bring the refund down/ })).toBeNull();
});

it("does not explain an arm it can reduce, and does not explain a row with nothing queued", async () => {
  // The other half: the sentence is for the arms the screen cannot move. On a reducible row the amber
  // paragraph is the explanation, and on a row with no refund there is nothing to explain.
  respondWith([row()]);
  await openPanel();
  expect(document.getElementById("chargeback-reduce-why")).toBeNull();

  cleanup();
  respondWith([row({ refundStatus: null, refundOwedMinor: 0 })]);
  await openPanel();
  expect(document.getElementById("chargeback-reduce-why")).toBeNull();
});

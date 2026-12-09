/**
 * @jest-environment jsdom
 */
// Row 1193. The screen a person works the expiry queue from.
//
// The row's whole point is that an order the automatic action could not settle stops being
// nobody's: it has a reason, a due time, an owner and a decision. These cases render the
// screen with a row of each shape and assert what a person actually reads - the reason in
// words, the due time and whether it has passed, who holds the row, and the four decisions
// with the note that records why.
//
// They also pin the limit: nothing on this screen completes, cancels, expires or refunds an
// order. The decision is a record, and the copy says so, because a screen that offered an
// action its route does not perform is the defect row 1168 was.
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  MIN_NOTE_LENGTH,
  ReconciliationWorkQueue,
  dueState,
  reasonSentence,
  type WorkItemRow,
} from "../../apps/admin-ui/src/app/dashboard/reconciliation-work/page";
import { WORK_ITEM_DECISIONS, decisionLabel } from "@packages/utils/reconciliation-work-decisions";
import { ORDER_EXPIRY_REASON_CODES } from "../../apps/order-service/src/utils/order-expiry-escalation";

const now = new Date("2026-12-09T02:00:00Z");

const row = (overrides: Partial<WorkItemRow> = {}): WorkItemRow => ({
  id: "wi_1",
  subjectId: "order_1",
  queue: "order_expiry",
  reasonCode: "payment_unconfirmed_at_expiry",
  ownerId: null,
  dueAt: "2026-12-09T01:00:00Z",
  createdAt: "2026-12-09T01:00:00Z",
  order: {
    id: "order_1",
    status: "pending_payment",
    total: 250,
    paymentMethod: "Credit Card",
    user: { id: "buyer_1", name: "Buyer One" },
    shop: { id: "shop_1", name: "Shop One" },
  },
  ...overrides,
});

const renderQueue = (items: WorkItemRow[], onTake = jest.fn(), onDecide = jest.fn()) =>
  render(<ReconciliationWorkQueue items={items} now={now} onTake={onTake} onDecide={onDecide} />);

describe("the expiry queue screen", () => {
  it("says why the row is here in words, not in a code", () => {
    renderQueue([row()]);
    expect(
      screen.getByText(/still reported this order's payment as open when the checkout window ended/),
    ).toBeTruthy();
  });

  it("names a code it does not know instead of showing the row without a reason", () => {
    expect(reasonSentence("something_new")).toContain("something_new");
  });

  it("has a sentence for every code the queue can carry", () => {
    // The screen keys on the code, which is why its wording is its own table rather than the
    // order's stamp sentence - but the keys have to be the codes the service can write. A code
    // added on the service side without one here is a row whose reason reads "queued for a
    // reason this screen does not know" to the person who has to act on it.
    for (const code of ORDER_EXPIRY_REASON_CODES) {
      expect(reasonSentence(code)).not.toContain("does not know");
    }
  });

  it("shows the due time and marks it past, so an aging row is not read as a fresh one", () => {
    renderQueue([row({ dueAt: "2026-12-08T23:00:00Z" })]);
    expect(screen.getByText("Overdue by 3h")).toBeTruthy();
  });

  it("shows a row that is not due yet as due, without the overdue mark", () => {
    renderQueue([row({ dueAt: "2026-12-09T04:00:00Z" })]);
    expect(screen.getByText("Due in 2h")).toBeTruthy();
    expect(screen.queryByText(/Overdue/)).toBeNull();
  });

  it("computes the due state itself, including the boundary", () => {
    expect(dueState("2026-12-09T02:00:00Z", now)).toEqual({ overdue: false, label: "Due now" });
    expect(dueState("2026-12-09T01:00:00Z", now)).toEqual({ overdue: true, label: "Overdue by 1h" });
  });

  it("offers Take it on a row nobody holds, and says Taken once someone does", () => {
    const onTake = jest.fn();
    const { rerender } = renderQueue([row()], onTake);
    fireEvent.click(screen.getByRole("button", { name: "Take it" }));
    expect(onTake).toHaveBeenCalledWith("wi_1");

    rerender(
      <ReconciliationWorkQueue
        items={[row({ ownerId: "admin_2" })]}
        now={now}
        onTake={onTake}
        onDecide={jest.fn()}
      />,
    );
    expect(screen.getByText("Taken")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Take it" })).toBeNull();
  });

  it("offers exactly the four decisions, and will not record one without a note", () => {
    const onDecide = jest.fn();
    renderQueue([row()], jest.fn(), onDecide);

    fireEvent.click(screen.getByRole("button", { name: "Record what the payment did" }));

    const select = screen.getByLabelText("What the payment did") as HTMLSelectElement;
    expect(select.options).toHaveLength(WORK_ITEM_DECISIONS.length);
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(
      WORK_ITEM_DECISIONS.map((decision) => decisionLabel(decision)),
    );

    const record = screen.getByRole("button", { name: "Record decision" }) as HTMLButtonElement;
    expect(record.disabled).toBe(true);

    const note = screen.getByLabelText("What you found");
    fireEvent.change(note, { target: { value: "   short   " } });
    expect(record.disabled).toBe(true);

    fireEvent.change(note, { target: { value: "  Captured at Stripe on 8 Dec, order left pending.  " } });
    expect((note as HTMLTextAreaElement).value.trim().length).toBeGreaterThanOrEqual(MIN_NOTE_LENGTH);
    expect(record.disabled).toBe(false);

    fireEvent.change(select, { target: { value: "payment_taken" } });
    fireEvent.click(record);
    expect(onDecide).toHaveBeenCalledWith("wi_1", "payment_taken", "Captured at Stripe on 8 Dec, order left pending.");
  });

  it("says on the screen that nothing here moves an order, and offers no control that would", () => {
    renderQueue([row()]);
    expect(
      screen.getByText(/Nothing here completes, cancels or refunds an order/),
    ).toBeTruthy();
    const labels = screen
      .getAllByRole("button")
      .map((button) => (button.textContent ?? "").toLowerCase());
    for (const forbidden of ["complete", "cancel order", "refund", "expire", "close order"]) {
      expect(labels.some((label) => label.includes(forbidden))).toBe(false);
    }
  });

  it("keeps a row whose order is gone, and says the queue row is the record", () => {
    renderQueue([row({ order: null })]);
    expect(screen.getByText(/the order row is gone; the queue row is the only record/)).toBeTruthy();
  });

  it("tells a person when there is nothing waiting rather than showing an empty table", () => {
    renderQueue([]);
    expect(screen.getByText(/Nothing is waiting\./)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows the order's own facts beside the queue row, so nobody has to open it to decide", () => {
    renderQueue([row()]);
    const cell = within(screen.getByTestId("work-item-wi_1"));
    expect(cell.getByText(/pending_payment/)).toBeTruthy();
    expect(cell.getByText(/Buyer One/)).toBeTruthy();
  });
});

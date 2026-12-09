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
  recordDraft,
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
    // Four decisions and one placeholder. The placeholder is what makes "no decision chosen"
    // representable at all, and it is not a decision: it carries an empty value and the screen
    // refuses to record it, which the case below pins.
    expect(select.options).toHaveLength(WORK_ITEM_DECISIONS.length + 1);
    expect(select.options[0].value).toBe("");
    expect(Array.from(select.options).slice(1).map((option) => option.textContent)).toEqual(
      WORK_ITEM_DECISIONS.map((decision) => decisionLabel(decision)),
    );

    const record = screen.getByRole("button", { name: "Record decision" }) as HTMLButtonElement;
    expect(record.disabled).toBe(true);

    const note = screen.getByLabelText("What you found");
    fireEvent.change(note, { target: { value: "   short   " } });
    expect(record.disabled).toBe(true);

    fireEvent.change(note, { target: { value: "  Captured at Stripe on 8 Dec, order left pending.  " } });
    expect((note as HTMLTextAreaElement).value.trim().length).toBeGreaterThanOrEqual(MIN_NOTE_LENGTH);
    // A note alone is not a finding: the decision is what says what the payment did, and until
    // one is chosen the button stays shut even with a full note in the box.
    expect(record.disabled).toBe(true);

    fireEvent.change(select, { target: { value: "payment_taken" } });
    expect(record.disabled).toBe(false);
    fireEvent.click(record);
    expect(onDecide).toHaveBeenCalledWith("wi_1", "payment_taken", "Captured at Stripe on 8 Dec, order left pending.");
  });

  it("will not record a decision nobody picked", () => {
    // The default was payment_taken: the most consequential of the four values, the one that
    // asserts a sale, selected before the person has asserted anything. The decisions module
    // argues this shape out for still_unknown - "a decision, with a name and a time on it, and
    // never a default" - and the argument is stronger for the value that records money taken.
    renderQueue([row()]);
    fireEvent.click(screen.getByRole("button", { name: "Record what the payment did" }));

    const select = screen.getByLabelText("What the payment did") as HTMLSelectElement;
    expect(select.value).toBe("");
    // A note alone is not a finding: the button stays shut until both are there.
    fireEvent.change(screen.getByLabelText("What you found"), {
      target: { value: "I checked the provider dashboard and the intent is still open." },
    });
    const record = screen.getByRole("button", { name: "Record decision" }) as HTMLButtonElement;
    expect(record.disabled).toBe(true);
  });

  it("records only its own row's decision, and only when one was chosen", () => {
    // The rule itself, exercised without a browser: the button's disabled attribute cannot be
    // clicked in jsdom, so the thing that actually refuses has to be callable on its own. Four
    // refusals and one record, so the case proves both directions.
    const onDecide = jest.fn();

    expect(recordDraft(null, "wi_1", onDecide)).toBe(false);
    expect(
      recordDraft({ id: "wi_2", decision: "payment_taken", note: "About another row." }, "wi_1", onDecide),
    ).toBe(false);
    expect(recordDraft({ id: "wi_1", decision: "", note: "A note with no decision." }, "wi_1", onDecide)).toBe(
      false,
    );
    expect(onDecide).not.toHaveBeenCalled();

    // Its own row, a decision chosen: the row's decision, the note with its outer whitespace
    // gone, and a true so a caller can tell it recorded something.
    expect(
      recordDraft({ id: "wi_1", decision: "still_unknown", note: "  Checked the dashboard.  " }, "wi_1", onDecide),
    ).toBe(true);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith("wi_1", "still_unknown", "Checked the dashboard.");
  });

  it("does not carry one row's note into another row's box", () => {
    // The note is the record of why a row left the queue, and the audit log copies it. A note
    // written about order one and recorded against order two is worse than no note at all.
    renderQueue([row({ id: "wi_1", subjectId: "order_1" }), row({ id: "wi_2", subjectId: "order_2" })]);

    fireEvent.click(screen.getAllByRole("button", { name: "Record what the payment did" })[0]);
    fireEvent.change(screen.getByLabelText("What you found"), {
      target: { value: "Note about order one only." },
    });
    // The one button left is row two's, because row one is showing its form.
    fireEvent.click(screen.getAllByRole("button", { name: "Record what the payment did" })[0]);

    expect((screen.getByLabelText("What you found") as HTMLTextAreaElement).value).toBe("");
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

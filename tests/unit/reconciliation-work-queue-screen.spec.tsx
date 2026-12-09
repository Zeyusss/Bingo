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
// Since row 1139 the decision lands, and the screen says what each option will do to the order:
// the sentences arrive from the route with the row, so the label and the write behind it are one
// sentence, and an option the handler refuses is shown disabled with its reason rather than hidden.
// A person who cannot see why an option is gone picks the nearest one that works, and on this screen
// the nearest one moves somebody's money.
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  ReconciliationWorkQueue,
  dueState,
  reasonSentence,
  recordDraft,
  NOTE_BOX_MAX_HEIGHT_PX,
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

  it("offers exactly the four decisions, each with the landing it produces, and will not record one without a note", () => {
    const onDecide = jest.fn();
    renderQueue([row()], jest.fn(), onDecide);

    fireEvent.click(screen.getByRole("button", { name: "Record what the payment did" }));

    const choices = within(screen.getByRole("radiogroup", { name: "What the payment did" })).getAllByRole("radio");
    expect(choices).toHaveLength(WORK_ITEM_DECISIONS.length);
    expect(choices.map((choice) => choice.closest("label")?.textContent?.trim().split("\n")[0])).toEqual(
      WORK_ITEM_DECISIONS.map((decision) => decisionLabel(decision)),
    );
    // Nothing is chosen for anyone: the most consequential value is the one that asserts a sale.
    expect(choices.every((choice) => (choice as HTMLInputElement).checked)).toBe(false);

    const record = screen.getByRole("button", { name: "Record decision" }) as HTMLButtonElement;
    expect(record.disabled).toBe(true);

    const note = screen.getByLabelText("What you found");
    fireEvent.change(note, { target: { value: "   short   " } });
    expect(record.disabled).toBe(true);

    fireEvent.change(note, { target: { value: "  Captured at Stripe on 8 Dec, order left pending.  " } });
    // A note alone is not a finding: the decision is what says what the payment did.
    expect(record.disabled).toBe(true);

    fireEvent.click(choices[0]);
    expect(record.disabled).toBe(false);
    fireEvent.click(record);
    expect(onDecide).toHaveBeenCalledWith("wi_1", "payment_taken", "Captured at Stripe on 8 Dec, order left pending.");
  });

  it("will not record a decision nobody picked", () => {
    // The default was payment_taken: the most consequential of the four values, the one that
    // asserts a sale, selected before the person has asserted anything.
    renderQueue([row()]);
    fireEvent.click(screen.getByRole("button", { name: "Record what the payment did" }));

    const choices = within(screen.getByRole("radiogroup", { name: "What the payment did" })).getAllByRole("radio");
    expect(choices.every((choice) => (choice as HTMLInputElement).checked)).toBe(false);
    fireEvent.change(screen.getByLabelText("What you found"), {
      target: { value: "I checked the provider dashboard and the intent is still open." },
    });
    const record = screen.getByRole("button", { name: "Record decision" }) as HTMLButtonElement;
    expect(record.disabled).toBe(true);
  });

  it("shows what each option does to the order, and disables the ones this order cannot take with the reason", () => {
    // The route plans the options against the order; this is the payload for a Paid order, where
    // "nothing was taken" is refused. The sentences are the route's, not the screen's.
    const options = [
      {
        decision: "payment_taken" as const,
        label: decisionLabel("payment_taken"),
        sentence: "Clears the reconciliation stamp on the order and leaves its status and money fields as they are.",
        enabled: true,
        disabledReason: null,
        refundAmountMinor: null,
      },
      {
        decision: "no_payment_taken" as const,
        label: decisionLabel("no_payment_taken"),
        sentence: "This order is Paid, so nothing taken cannot be recorded.",
        enabled: false,
        disabledReason: "This order is Paid, so nothing taken cannot be recorded.",
        refundAmountMinor: null,
      },
    ];
    renderQueue([row({ options })]);

    expect(screen.getByText(/Recording what the payment did lands on the order/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Record what the payment did" }));

    const choices = within(screen.getByRole("radiogroup", { name: "What the payment did" })).getAllByRole("radio");
    expect((choices[0] as HTMLInputElement).disabled).toBe(false);
    expect((choices[1] as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText("This order is Paid, so nothing taken cannot be recorded.")).toBeTruthy();

    fireEvent.click(choices[0]);
    expect(
      screen.getByText("Clears the reconciliation stamp on the order and leaves its status and money fields as they are."),
    ).toBeTruthy();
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

  // The note box grows with the note and stops at a cap. jsdom does no layout, so the height the
  // text needs and the box's own borders are modelled here; what the case pins is that the box
  // takes the height the text needs, stops at the cap, and puts back the scroll position it read
  // before measuring - which is the difference between a note whose first line stays readable and
  // one that jumps to the top on every keystroke past the cap.
  it("grows the note box to a cap, and puts back the scroll position it read", () => {
    const onDecide = jest.fn();
    renderQueue([row()], jest.fn(), onDecide);
    fireEvent.click(screen.getByRole("button", { name: "Record what the payment did" }));

    const refunded = within(screen.getByRole("radiogroup", { name: "What the payment did" })).getAllByRole(
      "radio",
    )[2] as HTMLInputElement;
    fireEvent.click(refunded);
    expect(refunded.checked).toBe(true);
    const box = screen.getByLabelText("What you found") as HTMLTextAreaElement;

    // Two 20px lines and 8px of padding above and below: the height the box has at rest, so the
    // first change leaves it where it is rather than shrinking it.
    let textHeight = 56;
    // The text's own height, or the box's own height where that is larger - which is what a browser
    // reports for a box with more room than text, and the reason the box is reset to "auto" before
    // each measurement.
    Object.defineProperty(box, "scrollHeight", {
      configurable: true,
      get: () => Math.max(textHeight, parseFloat(box.style.height) || 0),
    });
    // The box is border-box, so its own height and its content height differ by the borders.
    const BORDER = 2;
    Object.defineProperty(box, "offsetHeight", {
      configurable: true,
      get: () => (parseFloat(box.style.height) || 58) + BORDER,
    });
    Object.defineProperty(box, "clientHeight", {
      configurable: true,
      get: () => parseFloat(box.style.height) || 58,
    });
    let scrollTop = 0;
    // Every position the box writes, so the case can tell a restore from a no-op.
    const scrollAssignments: number[] = [];
    Object.defineProperty(box, "scrollTop", {
      configurable: true,
      // jsdom does no layout, so the browser's own rule is modelled here: a box reset to "auto"
      // fits its text, which leaves nothing to scroll, and its scrollTop clamps to 0. That is what
      // makes the order of the read and the reset observable - a read taken after the reset reads
      // 0, and the box writes 0 back.
      get: () => (box.style.height === "auto" ? 0 : scrollTop),
      set: (value: number) => {
        scrollTop = value;
        scrollAssignments.push(value);
      },
    });

    // Two rows' worth: the box takes the height the text needs, which is the height it had plus the
    // borders it draws - 58, the height rows={2} already gives it, so nothing moves.
    fireEvent.change(box, { target: { value: "Captured at Stripe on 8 Dec." } });
    expect(box.style.height).toBe(`${56 + BORDER}px`);

    // Past two rows it grows, and it grows only as far as the cap.
    textHeight = 220;
    // Where a browser leaves a box whose caret is at the end of a long note.
    scrollTop = 96;
    fireEvent.change(box, {
      target: {
        value:
          "Checked the provider dashboard: the payment was captured at 09:12 and the order was " +
          "left pending, so nothing needs doing here beyond recording what the provider shows.",
      },
    });
    expect(box.style.height).toBe(`${NOTE_BOX_MAX_HEIGHT_PX}px`);
    // The box reads the position, resets the height to measure it, and puts the position back. The
    // reset is what makes the order matter: while the box is at "auto" it has no overflow and its
    // scrollTop clamps to 0, so a read taken after the reset reads 0 and the box writes 0 back,
    // jumping the view to the top of the note on every keystroke past the cap. jsdom does no layout,
    // so the clamp above is modelled rather than measured; what this pins is the order of the read
    // and the reset, and that the position read is the position written back.
    expect(scrollTop).toBe(96);
    expect(scrollAssignments.at(-1)).toBe(96);

    // The cap does not cost the cell its choice: the radio picked above is still the one checked, and
    // the record carries that decision with the note as typed.
    expect(refunded.checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Record decision" }));
    expect(onDecide).toHaveBeenCalledWith(
      "wi_1",
      "payment_refunded",
      expect.stringContaining("Checked the provider dashboard"),
    );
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

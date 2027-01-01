/**
 * @jest-environment jsdom
 */
// The refund queue's row for an order with no history at all.
//
// An order created through the app always writes order_placed, so a row with no events did not come
// through the app - a seed, a hand insert or a restored dump. The queue shows it anyway, because
// hiding a row that holds money is the worse failure: if such an order is real, a person is the only
// thing that can act. What it must not do is show it as an ordinary row, because then the person
// trusts a surface that cannot account for the money.
//
// Three shapes, because the field has three answers: no history, history, and the read that could not
// tell. The last one is the reason the field is not a boolean - a marker that went quiet on a
// database hiccup would be worse than no marker.
//
// Row todo-01MAAERF14FV07M9T8FX25W69M: the marker used to print "Nothing here says why" and to give
// the reference advice on every row that carried it. The first was false wherever the row's own
// sentence gave the reason - ORD-1160 printed that its payment was taken back through a chargeback
// beside a marker saying nothing here says why - and the second named a control the chargeback rows
// deliberately do not have. So the cases below pin the two halves separately: the log fact on every
// marked row, the advice only where the control it names is drawn.
import React from "react";
import { render, screen, cleanup } from "@testing-library/react";

jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children }: any) => React.createElement("a", { href }, children),
}));

import RefundsTable from "../../apps/admin-ui/src/app/dashboard/refunds/RefundsTable";
import type { RefundQueueRow } from "../../apps/admin-ui/src/utils/refund-queue";

const row = (over: Partial<RefundQueueRow> = {}): RefundQueueRow =>
  ({
    id: "o1",
    orderNumber: "ORD-1224",
    status: "Paid",
    paymentMethod: "card",
    total: 50000,
    refundStatus: "manual",
    refundNote: "A person has to send this refund.",
    canSettle: true,
    settleKind: "pay_by_hand",
    ...over,
  }) as RefundQueueRow;

const draw = (rows: RefundQueueRow[]) =>
  render(React.createElement(RefundsTable, { rows, onSettle: jest.fn() }));

const NO_HISTORY =
  "This order has no history on record: its event log is empty, so there is no record of the steps that led here.";
const COULD_NOT_READ =
  "This order's history could not be read just now, so nothing here says whether it has one.";
const ADVICE = "Record the reference when you move money on it.";

// The marker's own words, whichever of the three shapes this row is.
const marker = () => document.querySelector("[data-history-missing]")?.textContent ?? "";

afterEach(cleanup);

it("marks a row whose order has no history, in the block the person acts from", () => {
  draw([row({ historyMissing: true })]);

  const found = document.querySelector("[data-history-missing]") as HTMLElement | null;
  expect(found).toBeTruthy();
  expect(found?.textContent).toBe(`${NO_HISTORY} ${ADVICE}`);
  // Same block as the control: the marker and the settle button share the right-hand column, which
  // is where the person's eye is when they act. A footnote would let them act without reading it.
  const block = found?.closest("div.flex.shrink-0");
  expect(block).toBeTruthy();
  expect(block?.querySelector("button")).toBeTruthy();
  // And the row stays fully actionable: no disabled control, no extra click.
  expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(false);
});

it("says nothing on a row whose order has a history", () => {
  draw([row({ historyMissing: false })]);
  expect(screen.queryByText(/no history on record/)).toBeNull();
  expect(screen.queryByText(/could not be read just now/)).toBeNull();
});

it("says the history could not be read when the server could not tell", () => {
  draw([row({ historyMissing: null })]);
  expect(screen.getByText(/This order's history could not be read just now/)).toBeTruthy();
  // It does not claim the order has no history - the difference between the two sentences is the
  // whole reason the field has three answers.
  expect(screen.queryByText(NO_HISTORY)).toBeNull();
});

it("states the log and claims no cause, because the row cannot tell one", () => {
  draw([row({ historyMissing: true })]);
  const text = marker();
  // The fact is the empty event log and what follows from it. It is not the reason.
  expect(text).toContain("its event log is empty");
  expect(text).toContain("there is no record of the steps that led here");
  for (const guess of ["seed", "seeded", "data error", "lost", "corrupt", "fixture", "chargeback", "dispute", "case was decided"]) {
    expect(text.toLowerCase()).not.toContain(guess);
  }
  // The sentence this row replaced, kept here so it cannot come back: it was false on every row whose
  // own copy gives the reason, which is most of the rows this marker is drawn on.
  expect(text).not.toContain("Nothing here says why");
});

it("prints the reference advice where the row offers the control it names", () => {
  draw([row({ historyMissing: true })]);
  expect(marker()).toBe(`${NO_HISTORY} ${ADVICE}`);
  // And on the unreadable arm, which is a different fact and the same control.
  cleanup();
  draw([row({ historyMissing: null })]);
  expect(marker()).toBe(`${COULD_NOT_READ} ${ADVICE}`);
});

describe("and does not print it where the row has nothing to record a reference on", () => {
  it("a chargeback the bank already took back: no control at all", () => {
    draw([
      row({
        historyMissing: true,
        handPayoutBlocked: "This payment was taken back through a chargeback, so the buyer already has the money.",
        handPayoutBlockedLost: true,
        canSettle: false,
      }),
    ]);

    // The row's own sentence is the reason, and the marker no longer argues with it.
    expect(screen.getByText(/taken back through a chargeback/)).toBeTruthy();
    expect(marker()).toBe(NO_HISTORY);
    expect(screen.getByText("Not payable by hand")).toBeTruthy();
    expect(screen.queryByText(/Record the reference/)).toBeNull();
  });

  it("a case decided with its payout not fully recorded: a link, not a payout", () => {
    draw([
      row({
        historyMissing: true,
        handPayoutOverdueAt: "2026-12-19T08:00:00.000Z",
        settleThroughCase: true,
        canSettle: false,
      }),
    ]);

    expect(screen.getByText(/This case was decided over a day ago and its payout is not fully recorded/)).toBeTruthy();
    expect(marker()).toBe(NO_HISTORY);
    expect(screen.getByText("Open the case")).toBeTruthy();
    expect(screen.queryByText(/Record the reference/)).toBeNull();
  });

  it("a chargeback loss close: a button, and it takes no reference", () => {
    draw([
      row({
        historyMissing: true,
        settleKind: "close_chargeback_loss",
        handPayoutBlocked: "The bank returned this money, so there is nothing to send.",
        handPayoutBlockedLost: true,
        canSettle: false,
      }),
    ]);

    expect(marker()).toBe(NO_HISTORY);
    expect(screen.queryByText(/Record the reference/)).toBeNull();
  });
});

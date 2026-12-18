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
  "This order has no history on record. Nothing here says why - record the reference when you move money on it.";

afterEach(cleanup);

it("marks a row whose order has no history, in the block the person acts from", () => {
  draw([row({ historyMissing: true })]);

  const marker = screen.getByText(NO_HISTORY);
  expect(marker).toBeTruthy();
  // Same block as the control: the marker and the settle button share the right-hand column, which
  // is where the person's eye is when they act. A footnote would let them act without reading it.
  const block = marker.closest("div.flex.shrink-0");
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

it("does not claim a cause, because the row cannot tell one", () => {
  draw([row({ historyMissing: true })]);
  const marker = screen.getByText(NO_HISTORY).textContent ?? "";
  for (const guess of ["seed", "seeded", "data error", "lost", "corrupt", "fixture"]) {
    expect(marker.toLowerCase()).not.toContain(guess);
  }
});

// A commitment names which window the money is in, and the fold reads it.
//
// `refund_committed` carries the figure and, on the writers that know it, a `window`: `pending`
// (the provider has it and has not paid out), `manual` (a person owes it), or `manual_pending` (the
// queue is paying it through the case route). The arm used to answer `refund_pending` for all three
// and throw the key away, so the reader picked the sentence up from the row's `refundStatus` column
// instead. That works while the column is ahead of the log and fails on the row this case is about:
// a cancelled order whose provider refused the refund and left a person to send it printed "We have
// not been able to confirm this refund yet. We are still watching it ...", which promises a provider
// check on money nobody was watching.
//
// The three shapes below are the three writers, not invented payloads: the cancel route
// (orders.ts, `window: refundStatus` where the arm's status is `manual` or `pending`), the case
// decision and reinstatement (`window: refundStatus`, `manual_pending`), and the cap and
// allocation writers, which move the figure and name no window at all.
import {
  deriveOrderState,
  orderStatusView,
  type DerivedOrderState,
  type StoredOrderEvent,
} from "@packages/utils/order-state";
import { refundLabelFor, refundLineFor } from "../../packages/utils/refund-copy";
import { refundStatusOf, refundViewOf } from "@packages/utils/refund-status";

const AT = new Date("2026-12-01T10:00:00.000Z");
const ev = (
  seq: number,
  kind: string,
  data: Record<string, unknown> | null = null,
): StoredOrderEvent => ({ seq, kind, actorType: "system", at: AT, data });

const fold = (events: StoredOrderEvent[]): DerivedOrderState => {
  const state = deriveOrderState(events);
  if (!state) throw new Error("the log folded to nothing; this row expects a state");
  return state;
};

const PLACED = [ev(1, "order_placed"), ev(2, "payment_settled")];

/** The row the readers take: the fold plus the columns the writers set beside it. */
const rowOf = (state: DerivedOrderState, refundStatus: string | null) => ({
  refundStatus,
  refundSettledMinor: 0,
  paymentMethod: "Credit Card",
  total: 500,
  state,
});

const PENDING_SENTENCE = refundLineFor("pending");
const HAND_SENTENCE = refundLineFor("manual_pending");

it("folds a cancellation's hand window to the manual state, not to pending", () => {
  const state = fold([...PLACED, ev(3, "cancelled"), ev(4, "refund_committed", { amountMinor: 50000, window: "manual" })]);
  expect(state.moneyState).toBe("refund_manual");
});

it("folds a case's hand-pending window to its own state", () => {
  const state = fold([
    ...PLACED,
    ev(3, "case_opened"),
    ev(4, "refund_committed", { amountMinor: 50000, caseId: "case-1", window: "manual_pending" }),
  ]);
  expect(state.moneyState).toBe("manual_pending");
});

it("folds a commitment that names no window to pending, as it always did", () => {
  const state = fold([...PLACED, ev(3, "refund_committed", { amountMinor: 50000 })]);
  expect(state.moneyState).toBe("refund_pending");
});

it("does not demote a hand window when a later movement names none", () => {
  // The cap and allocation writers move the commitment figure and say nothing about the route.
  // A movement is not a statement that a person stopped owing the money, so the window the
  // earlier event named stands.
  const state = fold([
    ...PLACED,
    ev(3, "refund_committed", { amountMinor: 20000, window: "manual_pending" }),
    ev(4, "refund_committed", { amountMinor: 5000 }),
  ]);
  expect(state.moneyState).toBe("manual_pending");
});

it("reads a cancelled hand refund as owed by hand, on a row whose column says manual", () => {
  // The measured shape: the column reads `manual` because the provider refused, and the log's own
  // commitment says which window. Before this arm read the key the buyer got the pending sentence.
  const state = fold([...PLACED, ev(3, "cancelled"), ev(4, "refund_committed", { amountMinor: 50000, window: "manual" })]);
  const row = rowOf(state, "manual");
  expect(refundStatusOf(row)).toBe("manual");
  const view = refundViewOf(row);
  expect(view.kind).toBe("status");
  expect("line" in view ? view.line : null).toBe(refundLineFor("manual"));
  expect("line" in view ? view.line : null).not.toBe(PENDING_SENTENCE);
});

it("reads a case hand payout as manual_pending from the log, with no column at all", () => {
  // The column is deliberately null: the fold has to answer this on its own, which is the whole
  // point of carrying the window. A reader that fell through to the column would answer nothing.
  const state = fold([...PLACED, ev(3, "refund_committed", { amountMinor: 50000, window: "manual_pending" })]);
  const row = rowOf(state, null);
  expect(refundStatusOf(row)).toBe("manual_pending");
  const view = refundViewOf(row);
  expect(view.kind).toBe("status");
  expect("label" in view ? view.label : null).toBe(refundLabelFor("manual_pending"));
  expect("line" in view ? view.line : null).toBe(HAND_SENTENCE);
});

it("prints the hand sentence under a cancelled order whose log named the hand window", () => {
  const state = fold([
    ...PLACED,
    ev(3, "cancelled"),
    ev(4, "refund_committed", { amountMinor: 50000, window: "manual_pending" }),
  ]);
  const view = orderStatusView(state, { refundMethod: "card", totalMajor: 500 });
  expect(view.lines).toContain(HAND_SENTENCE);
  expect(view.lines).not.toContain(PENDING_SENTENCE);
});

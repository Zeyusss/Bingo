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

it("clears the hand state when the release takes the last of the commitment off", () => {
  // The reopen shape: the case's own reservation released in full, the column cleared in the same
  // transaction. The hand sentence must stop - a person is not paying a payout that was withdrawn -
  // and the row falls back to `refund_pending`, which is what master answered on this shape before
  // the hand state existed. That fallback is a STOPGAP, not the honest state: on a reopened row it
  // still reads "we are still watching it" over money nothing is watching, and the honest answer is
  // the state the commitment displaced. A release carries an amount and not the commitment it took
  // back, so recovering that needs the fold to remember the window and what it displaced; that
  // design has its own row and reds this case when it lands.
  const state = fold([
    ...PLACED,
    ev(3, "case_opened"),
    ev(4, "refund_committed", { amountMinor: 50000, caseId: "case-1", window: "manual_pending" }),
    ev(5, "refund_released", { amountMinor: 50000 }),
  ]);
  expect(state.moneyState).toBe("refund_pending");
  expect(state.committedMinor).toBe(0);
  // The column cannot rescue this row and must not be relied on: the reopen clears it, so every
  // value it could carry has to answer the same thing, from the fold.
  for (const column of [null, "pending", "manual", "manual_pending"]) {
    expect(refundStatusOf(rowOf(state, column))).toBe("pending");
  }
});

it("KNOWN WRONG: a partial release leaves the hand state over a commitment a provider owns", () => {
  // Pinned because it is reachable and this cut does not fix it: a provider partial lands as a bare
  // commitment of 20000, a case decides 50000 by hand (70000 committed in all), and the reopen
  // releases the case's 50000. Committed falls to 20000, the zero test does not fire, and the row
  // keeps `manual_pending` although the only commitment left is the provider's. Master reads
  // `refund_pending` here, which is also wrong but does not claim a hand payout nobody is making.
  // The fold cannot do better while a release names an amount and not the commitment it released;
  // the remembered-window design replaces this case rather than adding to it.
  const state = fold([
    ...PLACED,
    ev(3, "refund_committed", { amountMinor: 20000 }),
    ev(4, "case_opened"),
    ev(5, "refund_committed", { amountMinor: 50000, caseId: "case-1", window: "manual_pending" }),
    ev(6, "refund_released", { amountMinor: 50000 }),
  ]);
  expect(state.committedMinor).toBe(20000);
  expect(state.moneyState).toBe("manual_pending");
});

it("leaves a bare commitment after a settlement reading pending, as it did before this cut", () => {
  // The reviewer's fourth case, measured rather than assumed: a bare commitment sets the provider
  // window whether or not money had already moved, so a settled row that gains one folds to
  // `refund_pending`. That is what master answers and this cut does not change it - the arm's
  // default is the same value it always wrote.
  //
  // The settled fact is not lost when the word moves, which is why this is right and not merely
  // unchanged: `refund_committed` adds to `committedMinor` and never to `refundedMinor`, and
  // `refund_settled` is the only arm that moves the figure, so the money that came back is still in
  // it, and the sentence about how much was refunded reads that figure rather than the state word.
  // What `refunded` asserts is that the journey is over; a commitment arriving after a settlement is
  // a new expectation, so that assertion is no longer true. Making the settled state stand would
  // mean the fold ignoring a kind because of the state before it - folding away a fact the log
  // carries, which is the failure this whole row exists to remove.
  //
  // Two things would overturn it, and either is a case with its own reason rather than a quiet
  // change here: a real path where a second refund is committed after a full settlement, not a
  // duplicate or a stale replay; or a surface that shows the state word to the buyer as "not
  // refunded" while `refundedMinor` says fully refunded.
  const state = fold([
    ...PLACED,
    ev(3, "refund_settled", { amountMinor: 50000, full: true }),
    ev(4, "refund_committed", { amountMinor: 1000 }),
  ]);
  expect(state.moneyState).toBe("refund_pending");
});

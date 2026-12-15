// A refund the queue pays back by hand and a refund a provider is completing share one money state.
//
// The fold has a single `refund_pending` for both windows: the row's `refundStatus` - `manual` or
// `manual_pending` for the hand-paid window - is a column the log never sees, so the sentence cannot
// be chosen from the fold alone. Without the caller passing the window, a buyer whose money is being
// sent by hand reads "We have not been able to confirm this refund yet. We are still watching it, and
// if we cannot confirm it, our team takes it over." That promises a provider check nobody is making,
// on money nobody is watching, and it is the sentence a hand-paid buyer is owed an answer to.
//
// Three cases, because the window and the method are different facts and the third is the one that
// stops someone reaching for the seller view's rule: the seller's list is silent for a hand payout
// because a seller is not owed an explanation, and a buyer who is owed the money is.
import {
  deriveOrderState,
  orderStatusView,
  type DerivedOrderState,
  type StoredOrderEvent,
} from "@packages/utils/order-state";
import { refundLineFor } from "../../packages/utils/refund-copy";

const AT = new Date("2026-12-01T10:00:00.000Z");
const ev = (seq: number, kind: string, extra: Partial<StoredOrderEvent> = {}): StoredOrderEvent => ({
  seq,
  kind,
  actorType: "system",
  at: AT,
  data: null,
  ...extra,
});

const fold = (events: StoredOrderEvent[]): DerivedOrderState => {
  const state = deriveOrderState(events);
  if (!state) throw new Error("the log folded to nothing; this row expects a state");
  return state;
};

// A paid order with a refund committed and not yet settled: the state both windows share.
const REFUND_PENDING = fold([ev(1, "order_placed"), ev(2, "payment_settled"), ev(3, "refund_committed")]);

const linesOf = (ctx: Record<string, any>): string[] =>
  orderStatusView(REFUND_PENDING, { refundSweepStopped: null, ...ctx }).lines as string[];

it("keeps the provider-window sentence for a card refund the provider is completing", () => {
  const lines = linesOf({ refundMethod: "card", refundHandPaid: false });
  expect(lines).toContain(refundLineFor("pending"));
  expect(lines).not.toContain(refundLineFor("manual_pending"));
});

it("tells a card buyer their refund is being sent by hand rather than watched", () => {
  // Same method, other window: the refund has been handed to a person, so the provider-window
  // sentence's promise is false even though the method is unchanged.
  const lines = linesOf({ refundMethod: "card", refundHandPaid: true });
  expect(lines).toContain(refundLineFor("manual_pending"));
  expect(lines).not.toContain(refundLineFor("pending"));
});

it("names no rail for a card buyer in the hand-paid window", () => {
  // Two clauses were tried here and both were false for somebody. "It will not appear on a
  // statement" is false for a transfer, which does appear on the statement of the account it
  // reached. "No refund will appear on your card" is false for the cash-on-delivery buyer this
  // state is mostly reached by, who never had a card in play. Nothing in the record says which
  // route the money took, so the sentence names no route: the money is owed, our team pays it.
  const lines = linesOf({ refundMethod: "card", refundHandPaid: true });
  const joined = lines.join(" ");
  expect(lines).toContain(refundLineFor("manual_pending"));
  expect(joined).not.toContain("statement");
  expect(joined).not.toContain("your card");
});

// The guards outrank the window. A row the sweep will not ask again has its own sentence - a case
// hold, a dispute stamp, a lost chargeback - and how the money travels does not change which of them
// is true. This is real but was unpinned: moving the hand-paid check above the three `stoppedBy`
// returns reds nothing, because no case compared the two ctxs.
for (const stop of ["caseHold", "disputeStamp", "chargebackLoss"] as const) {
  it(`keeps the ${stop} sentence ahead of the hand-paid window`, () => {
    const stopped = { refundMethod: "cash", refundSweepStopped: stop };
    expect(linesOf({ ...stopped, refundHandPaid: true })).toEqual(linesOf(stopped));
    // And it is not the hand sentence, which is what a check placed above the guards would print.
    expect(linesOf({ ...stopped, refundHandPaid: true })).not.toContain(refundLineFor("manual_pending"));
  });
}

it("tells a cash buyer the money is still owed and travels by hand, not that a provider is being checked", () => {
  // The third case, and the one the live stack hit: a cash-collected order refunded by hand. The
  // seller's list says nothing here because a seller is not owed the explanation; a buyer who is
  // owed money is.
  const lines = linesOf({ refundMethod: "cash", refundHandPaid: true });
  expect(lines).toContain(refundLineFor("manual_pending"));
  expect(lines).not.toContain(refundLineFor("pending"));
});

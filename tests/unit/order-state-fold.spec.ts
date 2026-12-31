// The fold's own table: a given sequence of events produces a given headline.
//
// Cut 1 proved the writer (every status change goes through one function) and the
// replay (the log reproduces the columns). Nothing proved the third claim the whole
// design rests on: that a sequence of facts means one particular state to a buyer.
// This file is that claim, written before any screen reads the fold, because cut 2
// puts it on the buyer's order page.
//
// Written against the cut-1 patch: commit b673fa4, tree a294341, patch-id
// 07bcac9cabd9e31037a05769ff77abc2f28a4832. It adds this file and changes no
// source, so cut 1's tree and patch-id are untouched.
//
// Every row asserts whole values, never fragments. The words are asserted by full
// equality against ORDER_HEADLINE_LABEL, so a row cannot pass on a version that
// says the same thing wrongly. The Part A sentences under the status line are not
// in code yet; they are asserted in the buyer page's spec once cut 2 writes them,
// and the row names here are the same row names used there.
//
// The precedence rows are the design, not a detail: where the money axis and the
// problem axis disagree, each one asserts which leads AND what the other is demoted
// to. A row that only asserted the headline would pass on a fold that dropped the
// demoted fact entirely.
import {
  ORDER_HEADLINE_LABEL,
  deriveOrderState,
  orderAxisOf,
  isTerminalHeadline,
  moneyStateOfStoredRow,
  readOrderStateProjection,
  type DerivedOrderState,
  type StoredOrderEvent,
} from "@packages/utils/order-state";
import { outstandingRefundMinor, refundSettledRefusesCancel } from "@packages/utils/cancel-refusal";

const AT = new Date("2026-12-01T10:00:00.000Z");

const ev = (
  seq: number,
  kind: string,
  extra: Partial<StoredOrderEvent> = {}
): StoredOrderEvent => ({
  seq,
  kind,
  actorType: "system",
  at: AT,
  data: null,
  ...extra,
});

/** The fold, refusing to invent a state for an empty log. */
const fold = (events: StoredOrderEvent[]): DerivedOrderState => {
  const state = deriveOrderState(events);
  if (!state) throw new Error("the log folded to nothing; this row expects a state");
  return state;
};

/** The buyer's status line, by whole value. */
const label = (state: DerivedOrderState): string => ORDER_HEADLINE_LABEL[state.headline];

describe("Part A - one row per state the log can produce", () => {
  it("A1 awaiting_payment reads Waiting for payment", () => {
    const state = fold([ev(1, "order_placed")]);
    expect(label(state)).toBe("Waiting for payment");
    expect(state.headline).toBe("awaiting_payment");
    expect(state.status).toBe("pending_payment");
    expect(state.deliveryStatus).toBe("Ordered");
    expect(state.moneyState).toBe("unpaid");
  });

  it("A2 placed on a paid card order reads Order placed", () => {
    const state = fold([ev(1, "order_placed"), ev(2, "payment_settled")]);
    expect(label(state)).toBe("Order placed");
    expect(state.headline).toBe("placed");
    expect(state.status).toBe("Paid");
    expect(state.moneyState).toBe("paid");
  });

  it("A3 placed on a cash order reads Order placed and is still unpaid", () => {
    const state = fold([ev(1, "cod_placed")]);
    expect(label(state)).toBe("Order placed");
    expect(state.headline).toBe("placed");
    expect(state.status).toBe("Pending");
    expect(state.deliveryStatus).toBe("Ordered");
    // The buyer has not paid: the status line may not say Paid, and cut 2's money
    // block reads this rather than the status word.
    expect(state.moneyState).toBe("unpaid");
  });

  it("A4 placed after a problem was closed without cancelling reads Order placed again", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "problem_reported"),
      ev(4, "dispute_resolved", { data: { outcome: "rejected" } }),
    ]);
    expect(label(state)).toBe("Order placed");
    expect(state.headline).toBe("placed");
    expect(state.problemOpen).toBe(false);
    expect(state.status).toBe("Paid");
    expect(state.moneyState).toBe("paid");
  });

  it("A5 packed reads Packed", () => {
    const state = fold([ev(1, "order_placed"), ev(2, "payment_settled"), ev(3, "packed")]);
    expect(label(state)).toBe("Packed");
    expect(state.deliveryStatus).toBe("Packed");
  });

  it("A6 shipped reads Shipped", () => {
    const state = fold([ev(1, "order_placed"), ev(2, "payment_settled"), ev(3, "shipped")]);
    expect(label(state)).toBe("Shipped");
    expect(state.deliveryStatus).toBe("Shipped");
  });

  it("A7 out_for_delivery reads Out for delivery, not the column's capital F", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "out_for_delivery"),
    ]);
    expect(label(state)).toBe("Out for delivery");
    // The column keeps the capital F; the words a buyer reads do not. Both are
    // asserted so a later tidy-up of either one is a failing test, not a drift.
    expect(state.deliveryStatus).toBe("Out for Delivery");
  });

  it("A8 delivered reads Delivered", () => {
    const state = fold([ev(1, "order_placed"), ev(2, "payment_settled"), ev(3, "delivered")]);
    expect(label(state)).toBe("Delivered");
    expect(state.deliveryStatus).toBe("Delivered");
  });

  it("A9 problem_reported with no case reads Problem reported", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "shipped"),
      ev(4, "problem_reported"),
    ]);
    expect(label(state)).toBe("Problem reported");
    expect(state.headline).toBe("problem_reported");
    expect(state.problemOpen).toBe(true);
    expect(state.caseOpen).toBe(false);
    // The step is still there to be the second line.
    expect(state.deliveryStatus).toBe("Shipped");
  });

  it("A10 problem_reported with a case open reads Problem reported and says a case is open", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "shipped"),
      ev(4, "problem_reported"),
      ev(5, "case_opened"),
    ]);
    expect(label(state)).toBe("Problem reported");
    expect(state.problemOpen).toBe(true);
    expect(state.caseOpen).toBe(true);
  });

  it("A11 a settled full refund reads Refunded", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "shipped"),
      ev(4, "refund_committed"),
      ev(5, "refund_settled", { data: { amountMinor: 500000, full: true } }),
    ]);
    expect(label(state)).toBe("Refunded");
    expect(state.headline).toBe("refunded");
    expect(state.moneyState).toBe("refunded");
    expect(state.refundedMinor).toBe(500000);
  });

  it("A12 cancelled by the buyer reads Cancelled and keeps the step it had", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "cancelled", { actorType: "buyer" }),
    ]);
    expect(label(state)).toBe("Cancelled");
    expect(state.status).toBe("Cancelled");
    // This row used to move the step as well, and its name said so. The ending is its own
    // fact now, so the step the parcel reached survives the cancellation - which makes this
    // shape and A13's the same shape, and that convergence is the whole point of the slice.
    expect(state.deliveryStatus).toBe("Ordered");
    expect(state.wasCancelled).toBe(true);
  });

  it("A13 an order closed by the platform reads Cancelled and leaves the step where it was", () => {
    const closed = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "order_closed"),
    ]);
    expect(label(closed)).toBe("Cancelled");
    expect(closed.status).toBe("Cancelled");
    // The webhook and job closers write the status only. The fold reproduces that
    // on purpose, because the replay compares it against the columns; cut 2's
    // screen reads the headline and never the step on a cancelled order.
    expect(closed.deliveryStatus).toBe("Ordered");

    const refused = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "completion_refused"),
    ]);
    expect(label(refused)).toBe("Cancelled");
    expect(refused.status).toBe("Cancelled");
  });

  it("A14 an abandoned payment reads Closed without payment", () => {
    const state = fold([ev(1, "order_placed"), ev(2, "payment_abandoned")]);
    expect(label(state)).toBe("Closed without payment");
    expect(state.headline).toBe("closed_unpaid");
    expect(state.status).toBe("abandoned");
    expect(state.moneyState).toBe("unpaid");
  });

  it("A14b an expired payment is closed unpaid, unless the money was already handed back", () => {
    const expired = fold([ev(1, "order_placed"), ev(2, "payment_expired")]);
    expect(label(expired)).toBe("Closed without payment");
    expect(expired.status).toBe("abandoned");

    const refundedAtExpiry = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "payment_expired", { data: { refundAlreadyBack: true } }),
    ]);
    expect(label(refundedAtExpiry)).toBe("Cancelled");
    expect(refundedAtExpiry.status).toBe("Cancelled");
  });
});

describe("Part B - where the money axis and the problem axis disagree", () => {
  it("B1 cancelled leads and the money is demoted to the line under it", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "packed"),
      ev(4, "cancelled", { actorType: "admin" }),
      ev(5, "refund_committed"),
    ]);
    // Leads: cancelled.
    expect(label(state)).toBe("Cancelled");
    expect(state.headline).toBe("cancelled");
    // Demoted: a refund in flight is a line under it, not the status.
    expect(state.moneyState).toBe("refund_pending");
    // Kept, and that is a change of where a fact lives rather than of what a screen shows:
    // the fold used to erase the step on cancellation so that no cancelled screen could
    // render it. Now the step is data and the ending is its own fact, so the rule "a
    // cancelled order does not show the step" is the screen's to keep, not the fold's - and
    // this assertion is the reminder that it is now possible to get that wrong.
    expect(state.deliveryStatus).toBe("Packed");
    expect(state.wasCancelled).toBe(true);
  });

  it("B2 refunded leads even when a problem was reported, and the problem is demoted", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "delivered"),
      ev(4, "problem_reported"),
      ev(5, "case_opened"),
      ev(6, "refund_committed"),
      ev(7, "refund_settled", { data: { amountMinor: 900000, full: true } }),
    ]);
    // Leads: the money outcome.
    expect(label(state)).toBe("Refunded");
    expect(state.headline).toBe("refunded");
    // Demoted but still returned: the flags survive so a support screen can read
    // them; the buyer's status position does not use them.
    expect(state.problemOpen).toBe(true);
    expect(state.caseOpen).toBe(true);
    expect(state.deliveryStatus).toBe("Delivered");
  });

  it("B3 refunded before it was ever delivered keeps the fact that it was not delivered", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "refund_committed"),
      ev(4, "refund_settled", { data: { amountMinor: 400000, full: true } }),
    ]);
    expect(label(state)).toBe("Refunded");
    // The demoted delivery line ("refunded before it was delivered") is chosen by
    // exactly this: a refunded headline with no delivered event.
    expect(state.deliveryStatus).toBe("Ordered");
    expect(state.deliveryStatus).not.toBe("Delivered");
  });

  it("B4 a problem leads over the step it was raised on, and the step is the second line", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "shipped"),
      ev(4, "problem_reported"),
    ]);
    // Leads: the problem.
    expect(label(state)).toBe("Problem reported");
    // Demoted: the parcel's position, still returned for the seller and for the
    // buyer's second line.
    expect(state.deliveryStatus).toBe("Shipped");
    // The money did not move, so nothing claims it did.
    expect(state.moneyState).toBe("paid");
  });

  it("B5 a dispute is a money line, never the status, and it survives a lost chargeback", () => {
    const opened = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "delivered"),
      ev(4, "chargeback_opened"),
    ]);
    // The delivery step keeps the headline: the buyer is told the order arrived and
    // separately that the bank is taking the money back.
    expect(label(opened)).toBe("Delivered");
    expect(opened.moneyState).toBe("disputed");

    const lost = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "delivered"),
      ev(4, "chargeback_opened"),
      ev(5, "chargeback_lost"),
    ]);
    expect(label(lost)).toBe("Delivered");
    expect(lost.moneyState).toBe("disputed");
  });

  it("B5b a won chargeback clears the dispute back to what the order kept", () => {
    const won = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "delivered"),
      ev(4, "chargeback_opened"),
      ev(5, "chargeback_won"),
    ]);
    expect(won.moneyState).toBe("paid");
    expect(won.refundedMinor).toBe(0);

    const wonAfterPartial = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "delivered"),
      ev(4, "refund_committed"),
      ev(5, "refund_settled", { data: { amountMinor: 150000, full: false } }),
      ev(6, "chargeback_opened"),
      ev(7, "chargeback_won"),
    ]);
    expect(wonAfterPartial.moneyState).toBe("partly_refunded");
    expect(wonAfterPartial.refundedMinor).toBe(150000);
  });

  // Row 3371. The writers answer `full` with `totalMinor > 0 && markerAfter >= totalMinor`, so a
  // zero-total order can never be full: the flag is false on an order whose refund settled nothing
  // because there was nothing to settle. The arm read that flag alone and classified the row
  // `partly_refunded`, and the buyer's card said part of their payment had come back when none of
  // it had. A settlement of zero is not a share of anything, so the state it found stands.
  it("B5c a settlement of nothing leaves the state it found, on an order with nothing to refund", () => {
    const zeroTotal = fold([
      ev(1, "order_placed", { data: { totalMinor: 0 } }),
      ev(2, "payment_settled"),
      // What a zero-total order's refund writes: the movement is zero and `full` is false, because
      // the writer's test is `totalMinor > 0 && markerAfter >= totalMinor` and a zero total can
      // never pass it.
      ev(3, "refund_settled", { data: { amountMinor: 0, full: false } }),
    ]);
    expect(zeroTotal.refundedMinor).toBe(0);
    expect(zeroTotal.moneyState).not.toBe("partly_refunded");
    expect(zeroTotal.moneyState).toBe("paid");

    // The arm either side of it still moves: a settlement with money in it is a part refund.
    const partPaid = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "refund_committed", { data: { amountMinor: 150000 } }),
      ev(4, "refund_settled", { data: { amountMinor: 150000, full: false } }),
    ]);
    expect(partPaid.moneyState).toBe("partly_refunded");
  });

  // Row 3371, the fixture the money lane found missing: no log paired a stated total with a
  // settlement of zero, so the two conjuncts that separate "nothing was refundable" from "nothing
  // was refunded on an order that has a total" stood on no case at all. Removing either of them
  // left the whole suite green.
  // Rows 3371 and 4309, and this assertion CHANGED - split rather than amended in place, so a later
  // reader can see that it moved and why. 3371 wrote the original reading: a settlement of zero on an
  // order with a total was a part refund, because "the keep-state arm is for the order with nothing to
  // refund, not for a zero movement". That sentence is about which branch the fold takes, and it was
  // right about the branch. What it did not ask is whether the word that branch produces is true. 4309
  // asked, and over a refunded figure of zero the word "partly refunded" tells a buyer a share came back
  // when nothing did. The word is a money word, so it follows the money. The keep-state arm keeps its own
  // pin in B5c, which is the shape its comment describes.
  it("B5d a settlement that stated a zero on an order with a total leaves no refund word over a zero figure", () => {
    const zeroOnATotal = fold([
      ev(1, "order_placed", { data: { totalMinor: 50_000 } }),
      ev(2, "payment_settled"),
      ev(3, "refund_settled", { data: { amountMinor: 0, full: false } }),
    ]);
    expect(zeroOnATotal.totalMinor).toBe(50_000);
    expect(zeroOnATotal.refundedMinor).toBe(0);
    // The state it found, not `partly_refunded`: a share of nothing did not come back, and the figure is
    // what the word has to agree with (row 4309).
    expect(zeroOnATotal.moneyState).toBe("paid");
    expect(zeroOnATotal.moneyState).not.toBe("partly_refunded");

    // And the same movement on the same total, with `full`: this leg CHANGED with row 4387. It used to
    // assert `refunded`, on the reading that the flag wins where the writer could answer it - which is
    // exactly the statement 4387 overturns, so it is the old reading of this invariant and not a second
    // one. A full claim over a figure of zero keeps the state it found now.
    //
    // The shape is not one a writer produces: `refund_settled` writes `amountMinor: increment` beside
    // `full: totalMinor > 0 && markerAfter >= totalMinor`, so a real writer reaching the total carries
    // the increment that got it there. This leg is hand-written, and it says so rather than pretending
    // to be a path.
    const fullOnATotal = fold([
      ev(1, "order_placed", { data: { totalMinor: 50_000 } }),
      ev(2, "payment_settled"),
      ev(3, "refund_settled", { data: { amountMinor: 0, full: true } }),
    ]);
    expect(fullOnATotal.refundedMinor).toBe(0);
    expect(fullOnATotal.moneyState).toBe("paid");
    expect(fullOnATotal.moneyState).not.toBe("refunded");
    expect(fullOnATotal.moneyState).not.toBe("partly_refunded");

    // And the other conjunct: a zero total does not make a settlement that DID move money into
    // "nothing happened". Without this fixture the `refundedAfter <= 0` half of the condition is
    // decided by no case, and dropping it leaves the suite green.
    const movedOnAZeroTotal = fold([
      ev(1, "order_placed", { data: { totalMinor: 0 } }),
      ev(2, "payment_settled"),
      ev(3, "refund_settled", { data: { amountMinor: 5_000, full: false } }),
    ]);
    expect(movedOnAZeroTotal.refundedMinor).toBe(5_000);
    expect(movedOnAZeroTotal.moneyState).toBe("partly_refunded");
  });

  // Row 4387: THE FLAG IS THE WRITER'S CLAIM ABOUT THE MARKER, NOT ABOUT THE FOLD'S FIGURE. The marker
  // counts commitments; the fold's figure is the money that MOVED. A settlement carrying the increment
  // that finished the marker therefore states less than the total, and the word said `refunded` over a
  // figure below it - which is not only a label: `outstandingRefundMinor` short-circuits on that word and
  // answered 0, and the cancel door reads the same word. The figure obeyed the word.
  it("B5h a full claim below the total leaves the word behind the figure, and the outstanding money readable", () => {
    const belowTheTotal = fold([
      ev(1, "order_placed", { data: { totalMinor: 50_000 } }),
      ev(2, "payment_settled"),
      ev(3, "refund_settled", { data: { amountMinor: 20_000, full: true } }),
    ]);
    expect(belowTheTotal.refundedMinor).toBe(20_000);
    expect(belowTheTotal.totalMinor).toBe(50_000);
    expect(belowTheTotal.moneyState).not.toBe("refunded");
    expect(belowTheTotal.moneyState).toBe("partly_refunded");
    // The two surfaces that read the word: the money still owed is readable again, and the door is shut
    // for the reason that is true (a refund is in flight), not for a word that said the money was back.
    //
    // `outstandingRefundMinor` takes the ORDER row, not the fold's state - it reads `refundSettledMinor`
    // where the fold calls the same money `refundedMinor` - so the row is built from the state here
    // rather than handed over whole. Passing the state directly would read a column the state does not
    // carry and answer the total as outstanding on every row, which is a green assertion about nothing.
    const asRow = (s: typeof belowTheTotal) => ({
      totalMinor: s.totalMinor,
      refundSettledMinor: s.refundedMinor,
      moneyState: s.moneyState,
    });
    expect(outstandingRefundMinor(asRow(belowTheTotal))).toBe(30_000);
    expect(refundSettledRefusesCancel(belowTheTotal)).toBe(true);

    // The same claim with nothing stated at all: the figure is zero, so the word may not claim a refund
    // either - it keeps the state it found rather than becoming `partly_refunded`.
    const nothingStated = fold([
      ev(1, "order_placed", { data: { totalMinor: 50_000 } }),
      ev(2, "payment_settled"),
      ev(3, "refund_settled", { data: { full: true } }),
    ]);
    expect(nothingStated.refundedMinor).toBe(0);
    expect(nothingStated.moneyState).toBe("paid");
    expect(nothingStated.moneyState).not.toBe("partly_refunded");
    expect(outstandingRefundMinor(asRow(nothingStated))).toBe(50_000);

    // And the clause that keeps a third direction from being invented: a figure that REACHES the total
    // without a full claim stays `partly_refunded`. That label understates and no money figure is wrong
    // for it - the money did come back, so 0 owed is correct there. The directions are not symmetric.
    const reachesWithoutClaim = fold([
      ev(1, "order_placed", { data: { totalMinor: 50_000 } }),
      ev(2, "payment_settled"),
      ev(3, "refund_settled", { data: { amountMinor: 50_000, full: false } }),
    ]);
    expect(reachesWithoutClaim.refundedMinor).toBe(50_000);
    expect(reachesWithoutClaim.moneyState).toBe("partly_refunded");
    expect(outstandingRefundMinor(asRow(reachesWithoutClaim))).toBe(0);
  });

  // Row 4309, the sequence the reviewer drove: THE UNSETTLE ARM LEAVES THE WORD BEHIND THE FIGURE.
  // settle 500, unsettle 500, then a settlement of 0 - the figure is 0 and the word still read
  // `partly_refunded`. Every leg asserts the state and the figure together, and the word is read off the
  // fold's state rather than from the number that produced it.
  it("B5e settle 500, unsettle 500 and a settlement of 0 leave no refund word over a figure of zero", () => {
    const legs = [
      ev(1, "order_placed", { data: { totalMinor: 50_000 } }),
      ev(2, "payment_settled"),
      ev(3, "refund_settled", { data: { amountMinor: 500, full: false } }),
    ];
    const afterSettle = fold(legs);
    expect(afterSettle.refundedMinor).toBe(500);
    expect(afterSettle.moneyState).toBe("partly_refunded");

    const unsettled = [...legs, ev(4, "refund_unsettled", { data: { amountMinor: 500 } })];
    const afterUnsettle = fold(unsettled);
    expect(afterUnsettle.refundedMinor).toBe(0);
    // The arm that knows the money came back must not leave the word saying it did not.
    expect(afterUnsettle.moneyState).not.toBe("partly_refunded");
    expect(afterUnsettle.moneyState).toBe("paid");

    const afterZeroSettlement = fold([
      ...unsettled,
      ev(5, "refund_settled", { data: { amountMinor: 0, full: false } }),
    ]);
    expect(afterZeroSettlement.refundedMinor).toBe(0);
    expect(afterZeroSettlement.moneyState).toBe(afterUnsettle.moneyState);
    expect(afterZeroSettlement.moneyState).not.toBe("partly_refunded");
  });

  // Row 4309, one state over from B5e, and the reviewer measured it rather than the label: a full
  // settlement whose whole movement is then unsettled left `refundedMinor` at 0 with the word
  // `refunded`. That word is not only a label - `outstandingRefundMinor` answers 0 for it and
  // `refundSettledRefusesCancel` refuses on it - so the buyer was told nothing was owed and the cancel
  // door was shut, on a row where every penny had come back to the shop.
  it("B5f a full settlement that is then wholly unsettled leaves no refund word and no closed door", () => {
    const state = fold([
      ev(1, "order_placed", { data: { totalMinor: 50_000 } }),
      ev(2, "payment_settled"),
      ev(3, "refund_settled", { data: { amountMinor: 50_000, full: true } }),
      ev(4, "refund_unsettled", { data: { amountMinor: 50_000 } }),
    ]);
    expect(state.refundedMinor).toBe(0);
    expect(state.moneyState).not.toBe("refunded");
    expect(state.moneyState).not.toBe("partly_refunded");
    expect(state.moneyState).toBe("paid");
    // The two surfaces that read the word, asserted from the state rather than from the label.
    expect(refundSettledRefusesCancel(state)).toBe(false);
    // Row 4390: the settled figure is required now, so the state is mapped explicitly - and that
    // mapping is the statement that on a fold state the settled money is the fold's `refundedMinor`.
    expect(outstandingRefundMinor({ ...state, refundSettledMinor: state.refundedMinor })).toBe(50_000);

    // The leg that was missing, and the reason this case passed for the wrong reason before: the state
    // carries no settled column at all, so the absent field produced 0 and the short-circuit was never
    // what answered. This one hands a settled figure of 0 with the word saying the whole payment came
    // back, and the answer is 0 - which can only come from the short-circuit at cancel-refusal.ts:246.
    expect(
      outstandingRefundMinor({ totalMinor: 50_000, refundSettledMinor: 0, moneyState: "refunded" }),
    ).toBe(0);
    // And the same row without the word: 0 settled is 0 settled, and the whole total is outstanding.
    expect(
      outstandingRefundMinor({ totalMinor: 50_000, refundSettledMinor: 0, moneyState: "paid" }),
    ).toBe(50_000);
  });

  // Row 4309, the guard on the clear, and the shape it must not touch: an unsettle LARGER than the
  // figure. The clamp absorbs the extra, so the figure reaches zero for a reason that is not "the money
  // came back" - the over-subtraction is its own problem - and the word must keep the reading it had
  // before this cut rather than state the opposite of what happened.
  it("B5g an unsettle larger than the figure keeps the word it had, because the clamp is not the money", () => {
    const state = fold([
      ev(1, "order_placed", { data: { totalMinor: 50_000 } }),
      ev(2, "payment_settled"),
      ev(3, "refund_settled", { data: { amountMinor: 500, full: false } }),
      ev(4, "refund_unsettled", { data: { amountMinor: 900 } }),
    ]);
    expect(state.refundedMinor).toBe(0);
    // The clear is guarded on the movement being covered by the figure: 900 was not covered by 500.
    expect(state.moneyState).toBe("partly_refunded");
  });

  it("B6 a partial refund keeps the step as the status and carries both numbers", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "delivered"),
      ev(4, "refund_committed"),
      ev(5, "refund_settled", { data: { amountMinor: 150000, full: false } }),
    ]);
    expect(label(state)).toBe("Delivered");
    expect(state.moneyState).toBe("partly_refunded");
    expect(state.refundedMinor).toBe(150000);
  });

  it("B7 a failed refund needs a person and does not move the status", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "shipped"),
      ev(4, "refund_committed"),
      ev(5, "refund_failed"),
    ]);
    expect(label(state)).toBe("Shipped");
    expect(state.moneyState).toBe("refund_manual");
  });

  it("B8 exactly three headlines are terminal, and the set is pinned whole", () => {
    const terminal = Object.keys(ORDER_HEADLINE_LABEL)
      .filter((headline) => isTerminalHeadline(headline as keyof typeof ORDER_HEADLINE_LABEL))
      .sort();
    // Pinned as a whole set: a new headline added later without a decision about
    // whether it is terminal fails here rather than in a screen that guessed.
    expect(terminal).toEqual(["cancelled", "closed_unpaid", "refunded"]);
  });
});

describe("Part C - what the fold does when it cannot know", () => {
  it("C1 no events folds to nothing, rather than to a default state", () => {
    expect(deriveOrderState([])).toBeNull();
    expect(deriveOrderState(undefined as unknown as StoredOrderEvent[])).toBeNull();
  });

  it("C2 a kind this build does not know changes nothing and throws nothing", () => {
    const known = [ev(1, "order_placed"), ev(2, "payment_settled")];
    const withUnknown = [
      ...known,
      ev(3, "some_future_kind", { data: { anything: true } }),
      ev(4, "another_future_kind"),
    ];
    expect(() => deriveOrderState(withUnknown)).not.toThrow();
    const unknown = fold(withUnknown);
    const plain = fold(known);
    // The fold ignores what it cannot read instead of guessing, so every derived
    // fact is identical to the state without those rows ...
    expect({ ...unknown, unknownKinds: [] }).toEqual({ ...plain, unknownKinds: [] });
    // ... and it says out loud that it skipped two kinds, once each, in order.
    // Ignoring a row is right; presenting the result as the whole truth is not,
    // and only the fold can say that it happened.
    expect(unknown.unknownKinds).toEqual(["some_future_kind", "another_future_kind"]);
  });

  it("C3 the fold reads by seq, not by the order the rows arrive in", () => {
    const rows = [
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "packed"),
      ev(4, "shipped"),
      ev(5, "problem_reported"),
    ];
    const shuffled = [rows[3], rows[0], rows[4], rows[2], rows[1]];
    expect(fold(shuffled)).toEqual(fold(rows));
  });

  it("C4 an undone cancellation restores the pair it replaced", () => {
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "shipped"),
      ev(4, "cancelled", { actorType: "buyer" }),
      ev(5, "cancellation_reverted", {
        data: { status: "Paid", deliveryStatus: "Shipped" },
      }),
    ]);
    expect(label(state)).toBe("Shipped");
    expect(state.status).toBe("Paid");
    expect(state.deliveryStatus).toBe("Shipped");
  });

  it("C5 a cancellation after an undone one folds to the same state as one cancellation", () => {
    // #2148's trade: a stale duplicate may apply a second cancellation after a revert, and the reason
    // that is safe is that the fold reads one cancellation state rather than counting them. Nothing
    // held that until now - C4 stops at the revert and never folds a second cancellation. The two logs
    // below are the whole argument, and the assertion is the whole state rather than the fields a
    // reader happens to print, because a fold that started counting would show up in a field this row
    // does not name.
    const once = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "cancelled", { actorType: "buyer" }),
    ]);
    const twice = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "cancelled", { actorType: "buyer" }),
      ev(4, "cancellation_reverted", { data: { status: "Paid" } }),
      ev(5, "cancelled", { actorType: "buyer" }),
    ]);

    expect(twice).toEqual(once);
    // Named as well as compared, so the row reads as the fact it pins: one cancellation state, no
    // count of them, and no money on a log that never carried a refund.
    expect(twice.status).toBe("Cancelled");
    expect(twice.moneyState).toBe("paid");
    expect(twice.wasCancelled).toBe(true);
    expect(twice.refundedMinor).toBe(0);
  });
});

// The order axis: the lifecycle reading the status block is built from. It is computed from the
// fields the fold already produced, never stored, so these rows assert it against folded states
// rather than against a snapshot - a stored copy could agree with a column that had gone stale.
describe("the order axis, read from the folded fields", () => {
  it("says awaiting_payment for an order nothing has been charged for", () => {
    const state = fold([ev(1, "order_placed")]);
    expect(orderAxisOf(state)).toBe("awaiting_payment");
  });

  it("says confirmed once the payment settled and the shop is working on it", () => {
    const state = fold([ev(1, "order_placed"), ev(2, "payment_settled")]);
    expect(state.headline).toBe("placed");
    expect(orderAxisOf(state)).toBe("confirmed");
  });

  it("does not answer the parcel on the order axis", () => {
    // The axis is the order's own lifecycle. A delivery is the fulfillment axis's fact - the
    // status block already prints it - and a "delivered" value here would put the parcel in
    // front of the order, which is the conflation this split exists to end.
    const state = fold([ev(1, "order_placed"), ev(2, "payment_settled"), ev(3, "delivered")]);
    expect(state.wasDelivered).toBe(true);
    expect(orderAxisOf(state)).toBe("confirmed");
  });

  it("says cancelled for an order a person ended", () => {
    const state = fold([ev(1, "order_placed"), ev(2, "payment_settled"), ev(3, "cancelled")]);
    expect(orderAxisOf(state)).toBe("cancelled");
  });

  it("says nothing about an order it knows nothing about", () => {
    // Not "confirmed": with neither field set there is no order to describe, and answering
    // confirmed would be the axis asserting a fact it has not read. The projection refuses a
    // null column today, so this is a guard on the function rather than a reachable row.
    expect(orderAxisOf({ status: null, deliveryStatus: null })).toBeNull();
  });

  it("says closed_unpaid for an order abandoned before payment", () => {
    // `payment_abandoned` is the kind that leaves an order unpaid and closed; `order_closed`
    // ends it as Cancelled, which is a different fact and a different axis value.
    const state = fold([ev(1, "order_placed"), ev(2, "payment_abandoned")]);
    expect(state.status).toBe("abandoned");
    expect(state.headline).toBe("closed_unpaid");
    expect(orderAxisOf(state)).toBe("closed_unpaid");
  });

  it("keeps the parcel fact on a delivered order that was then cancelled", () => {
    // The axis is about the order; deliveryStatus is about the parcel. Ending the order does
    // not un-deliver it, and the status block reads that fact to say "Your parcel arrived." under a
    // cancelled headline.
    const state = fold([
      ev(1, "order_placed"),
      ev(2, "payment_settled"),
      ev(3, "delivered"),
      ev(4, "order_closed"),
    ]);
    expect(orderAxisOf(state)).toBe("cancelled");
    expect(state.deliveryStatus).toBe("Delivered");
  });
});

// A refund figure that exists only as a column.
//
// The fold can only move `refundedMinor` from events, and the orders written before those events
// existed carry the figure in `orders.refundedMinor` with nothing in their log. Folding such a row
// alone answered 0 - "nothing came back" - over money that did. The figure now keeps its number and
// gains where it came from, and the fallback happens in one place so the two cannot disagree.
describe("a refund figure the log never named comes from the order's column, and says so", () => {
  const settled = (amountMinor: number) =>
    ev(2, "refund_settled", { data: { amountMinor, full: false } } as Partial<StoredOrderEvent>);

  it("takes the column when the log says nothing about the figure", () => {
    const state = deriveOrderState([ev(1, "order_placed")], 12_000)!;
    expect(state.refundedMinor).toBe(12_000);
    expect(state.refundedMinorSource).toBe("column");
  });

  it("keeps the log's figure when an arm moved it, whatever the column holds", () => {
    // The log is the account of what happened; the column is a running total a writer keeps. Where
    // they disagree the log wins and the replay is what reports the disagreement - so this case
    // pins the direction rather than leaving it to whichever value was read last.
    const state = deriveOrderState([ev(1, "order_placed"), settled(5_000)], 99_999)!;
    expect(state.refundedMinor).toBe(5_000);
    expect(state.refundedMinorSource).toBe("events");
  });

  it("answers none when neither the log nor the column carries a figure", () => {
    const state = deriveOrderState([ev(1, "order_placed")], null)!;
    expect(state.refundedMinor).toBe(0);
    expect(state.refundedMinorSource).toBe("none");
  });

  it("folds the log alone when the caller has no row in hand", () => {
    // The replay over stored events has no column to fall back to, and an absent argument says so
    // rather than passing a 0 that would read as a figure the row does not carry.
    const state = deriveOrderState([ev(1, "order_placed")])!;
    expect(state.refundedMinor).toBe(0);
    expect(state.refundedMinorSource).toBe("none");
  });

  it("reads a snapshot written before the field as events, and a column figure as column", () => {
    const base = {
      version: 3,
      status: "Confirmed",
      deliveryStatus: null,
      moneyState: "paid",
      paymentTerms: "prepaid",
      refundedMinor: 4_000,
      committedMinor: null,
      problemOpen: false,
      problemResolved: false,
      caseOpen: false,
      wasDelivered: false,
      wasCancelled: false,
      unattributedAt: null,
      unknownKinds: [],
    };
    // Every snapshot that could exist before this field was written from a fold that only moved the
    // figure from events, so `events` is the truth about it rather than a flattering default.
    expect(readOrderStateProjection(base)?.refundedMinorSource).toBe("events");
    expect(readOrderStateProjection({ ...base, refundedMinorSource: "column" })?.refundedMinorSource).toBe("column");
    // A value this build does not know is not a source, and the snapshot is refused rather than read
    // with a guessed provenance.
    expect(readOrderStateProjection({ ...base, refundedMinorSource: "guess" })).toBeNull();
  });
});

// A stored row with no events and a figure in its column.
//
// The list readers price a row from its snapshot and never fold a log. This case asks what they get
// when there is no usable snapshot and the column holds money: not a state, and not `none` either -
// `null`, which is the documented "the columns are all there is" answer a caller falls back from.
describe("a stored row with no events and a figure in its column", () => {
  it("answers null rather than a money state, so the caller falls back to the columns", () => {
    const answered = moneyStateOfStoredRow({ stateProjection: null, stateVersion: 0, refundedMinor: 12_000 });
    expect(answered).toBeNull();
    // The figure is not lost: the fold it would have read takes the column when it has events to
    // fold. This is the shape a caller with a log gets, and it is why the pass above is inert rather
    // than wrong.
    expect(deriveOrderState([ev(1, "order_placed")], 12_000)!.moneyState).toBe("unpaid");
    expect(deriveOrderState([ev(1, "order_placed")], 12_000)!.refundedMinor).toBe(12_000);
  });
});

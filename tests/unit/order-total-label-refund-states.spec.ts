// What each refund state does to the total's label, asked of the question the label answers.
//
// "Total Paid:" answers "was this order ever paid?", not "is it still paid?" - the module's own
// docblock says so, and the two internal order pages' case holds it (order-total-label-internal-
// pages.spec.tsx: a fully refunded order was paid, so it keeps the word). Every refund state is
// proof the order took money, including the three where the money has not come back: `manual` and
// `manual_pending` are refunds the provider would not send and a person still owes, and `failed` is
// an attempt on a payment that was captured. The order took money on all three.
//
// So the label reads a refund as on record on every state, and this case is what holds that: a
// predicate narrowed to the states where the money went back would print "Order total:" - the words
// for an order that never took money - over a refund a person still has to pay, on exactly the
// cancelled rows these three states live on. It reds in the other direction too: drop a state and
// the label falls back to the caller's `paid`, which is false on the row built here.
//
// The states are walked from the product's own runtime list rather than typed out, so a state added
// to the union is covered by this case the day it exists.
import { REFUND_STATES, type RefundState } from "../../packages/utils/refund-copy";
import { orderTotalLabel, refundIsOnRecord } from "../../packages/utils/order-total-label";

/** A cancelled order with a refund state on it, and no figure to carry the answer for it. */
const rowWithState = (state: RefundState) => ({
  status: "Cancelled",
  total: 300,
  refundStatus: state,
  refundedMinor: null,
  refundSettledMinor: null,
  refundOwedMinor: null,
  refundUnattributedAt: null,
  chargebackLostAt: null,
  refundCaseStatus: null,
});

describe.each([...REFUND_STATES])("a cancelled order whose refund is %s", (state) => {
  it("calls the total paid, because a refund is proof the order took money", () => {
    const row = rowWithState(state as RefundState);

    // The status alone carries it: every figure is null, so nothing but the state can answer.
    expect(refundIsOnRecord(row)).toBe(true);
    expect(orderTotalLabel(row, false)).toBe("Total Paid:");
  });
});

describe("the rows the label must still call an order total", () => {
  it("calls it the order total when nothing on the row says money moved", () => {
    // The arm that keeps the other word: nothing has happened to this money, so "Order total:" is
    // the true label and a predicate that answered true for everything is red here.
    const row = rowWithState("refunded");
    expect(orderTotalLabel({ ...row, refundStatus: null }, false)).toBe("Order total:");
  });

  it("still calls it paid when the caller says the money arrived", () => {
    const row = rowWithState("refunded");
    expect(orderTotalLabel({ ...row, refundStatus: null }, true)).toBe("Total Paid:");
  });
});

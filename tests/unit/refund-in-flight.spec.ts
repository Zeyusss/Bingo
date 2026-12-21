/**
 * What the buyer's "we are finishing the rest of the refund" sentence is allowed to claim.
 *
 * The page used to gate it on a cancel-door predicate, which is true whenever the settled figure
 * is short of the total - an arithmetic remainder. Two live rows show what that promised: a
 * partial case decision that left the case decided and closed, and a hand clear on a case still
 * awaiting the seller, where the line directly above the promise said the shop was still looking
 * at it. Neither row had a payment committed and unpaid.
 */
import { RESERVATION_REFUND_STATES } from "../../packages/utils/seller-ledger";
import { IN_FLIGHT_REFUND_STATE_LIST, isRefundState, refundInFlight } from "../../packages/utils/refund-in-flight";
import { HAND_PAYOUT_ARMS } from "../../packages/utils/refund-copy";

describe("a refund that is committed and unpaid", () => {
  it("is true when the order's own state is a reservation", () => {
    // A hand payout queued on the order: money a person has agreed to send and has not sent.
    expect(refundInFlight({ refundStatus: "manual_pending" })).toBe(true);
    expect(refundInFlight({ refundStatus: "pending" })).toBe(true);
    expect(refundInFlight({ refundStatus: "unverified" })).toBe(true);
  });

  it("is true when the case's state is a reservation, even with nothing on the order", () => {
    // The shape a case writes before anything moves: the order's column is empty and the case says
    // the payout is queued. Reading only the order would lose it.
    expect(refundInFlight({ refundStatus: null, caseRefundStatus: "manual_pending" })).toBe(true);
  });

  it("trims the state, the way every other reader of these columns does", () => {
    expect(refundInFlight({ refundStatus: " manual_pending " })).toBe(true);
  });
});

describe("a row where nothing is in flight", () => {
  it("is false on the partial-decision row the live drive produced", () => {
    // refundStatus refunded, the case decided and closed, the settled figure 50.00 of 300.00. The
    // 250.00 is total minus settled, and no one agreed to send it.
    expect(refundInFlight({ refundStatus: "refunded", caseRefundStatus: "refunded" })).toBe(false);
    expect(refundInFlight({ refundStatus: "refunded", caseRefundStatus: "manual_settled" })).toBe(false);
  });

  it("is false on the hand-clear row the second live drive produced", () => {
    // refundStatus null, the case awaiting_seller and undecided, 100.00 of 300.00 back.
    expect(refundInFlight({ refundStatus: null, caseRefundStatus: "awaiting_seller" })).toBe(false);
  });

  it("is false for a state this build does not know, rather than guessing", () => {
    expect(refundInFlight({ refundStatus: "escalated" })).toBe(false);
    expect(refundInFlight({})).toBe(false);
    expect(refundInFlight({ refundStatus: null, caseRefundStatus: null })).toBe(false);
  });
});

describe("the states themselves", () => {
  it("are the four the ledger reserves money against, so the copy cannot drift from the hold", () => {
    // Named again in the copy module rather than imported, because the page is a client component
    // and the ledger module is not. This is the pin that keeps the two lists the same four.
    expect([...IN_FLIGHT_REFUND_STATE_LIST].sort()).toEqual([...RESERVATION_REFUND_STATES].sort());
  });
});

describe("isRefundState", () => {
  it("tests membership of the list it is given, through the one normaliser", () => {
    const states = ["manual", "manual_pending"] as const;

    // In the list, and the padded spellings of the same state are in it too.
    for (const value of ["manual", "manual ", " manual", "manual\t", "manual_pending  "]) {
      expect({ value, answer: isRefundState(value, states) }).toEqual({ value, answer: true });
    }
    // A valid state that is NOT in the list: the case that tells a membership test from a
    // function that answers true for any non-empty string.
    expect(isRefundState("refunded", states)).toBe(false);
    // And not a state at all.
    expect(isRefundState("", states)).toBe(false);
    expect(isRefundState(null, states)).toBe(false);
    expect(isRefundState(undefined, states)).toBe(false);
    expect(isRefundState("something else", states)).toBe(false);
    expect(isRefundState("   ", states)).toBe(false);
  });

  it("is the same reading the hand-payout question was hand-writing", () => {
    // `isHandPayoutStatus` was this function written out with a cast (refund-copy.ts:313). The two
    // must answer together for every state, because one of them is now the other.
    for (const value of HAND_PAYOUT_ARMS.states) {
      expect(isRefundState(value, HAND_PAYOUT_ARMS.states)).toBe(true);
    }
    expect(isRefundState("refunded", HAND_PAYOUT_ARMS.states)).toBe(false);
    expect(isRefundState(" manual ", HAND_PAYOUT_ARMS.states)).toBe(true);
  });
});

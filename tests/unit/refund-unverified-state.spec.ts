// The buyer's side of an unread provider.
//
// The row now says "unverified" and the sweep asks again every half hour, so the
// sentence the buyer reads may promise a retry - but it may not promise a message
// (the page is the only channel that certainly carries it), may not say the money
// is owed (nobody has checked), and may not say it is coming.
import { deriveOrderState } from "../../packages/utils/order-state";
import { refundLineFor } from "../../packages/utils/refund-copy";
import { refundLine, refundStatusOf } from "../../apps/user-ui/src/shared/refund-status";

const cancelled = { seq: 1, kind: "cancelled", actorType: "buyer", data: {} };

describe("an unverified refund in the fold", () => {
  it("is its own money state, not the hand-settlement one", () => {
    const state = deriveOrderState([
      cancelled,
      { seq: 2, kind: "refund_unverified", actorType: "system", data: {} },
    ]);

    expect(state?.moneyState).toBe("refund_unverified");
    expect(state?.moneyState).not.toBe("refund_manual");
  });

  it("does not become the headline: the money is a line under the status", () => {
    const state = deriveOrderState([
      cancelled,
      { seq: 2, kind: "refund_unverified", actorType: "system", data: {} },
    ]);

    expect(state?.headline).toBe("cancelled");
  });

  it("keeps a later answered outcome able to overwrite it, because it is not terminal", () => {
    const state = deriveOrderState([
      cancelled,
      { seq: 2, kind: "refund_unverified", actorType: "system", data: {} },
      { seq: 3, kind: "refund_settled", actorType: "provider", data: { amountMinor: 10000, full: true } },
    ]);

    expect(state?.moneyState).toBe("refunded");
  });
});

describe("the sentence a buyer reads", () => {
  const line = refundLineFor("unverified");

  it("is the approved sentence, whole", () => {
    expect(line).toBe(
      "We could not reach your payment provider to check this refund. We will try again, and this page will show the answer once we have it.",
    );
  });

  it("promises the page rather than a message", () => {
    expect(line).not.toMatch(/we will (tell|notify|let you know)/i);
    expect(line).toContain("this page will show the answer");
  });

  it("does not say the money is owed, coming, or failed", () => {
    expect(line).not.toMatch(/still owed|by hand|has been issued|did not go through/i);
  });
});

describe("the page's refund chain", () => {
  // The chain is cashRefundLine, refundState, partialRefund, showRefundFailure, null.
  // A status the page does not know falls through all five and the buyer reads "Paid"
  // with no refund line - so a state added to the row without this is worse than the
  // gap it was meant to close.
  it("knows the state, so the line renders instead of falling through to nothing", () => {
    const order = {
      status: "Cancelled",
      refundStatus: "unverified",
      paymentMethod: "Credit Card",
      refundMethod: "card" as const,
    };

    expect(refundStatusOf(order)).toBe("unverified");
    expect(refundLine(refundStatusOf(order)!, order.refundMethod)).toBe(
      "We could not reach your payment provider to check this refund. We will try again, and this page will show the answer once we have it.",
    );
  });
});

describe("the folded unverified state wins over the column", () => {
  it("reads the log when the column says the refund was handed to a person", () => {
    expect(
      refundStatusOf({
        status: "Cancelled",
        refundStatus: "manual",
        paymentMethod: "Credit Card",
        refundMethod: "card" as const,
        state: { moneyState: "refund_unverified" },
      })
    ).toBe("unverified");
  });
});

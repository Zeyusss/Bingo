// Row 1271: a partly refunded order that then had a second refund queued read
// "partly refunded" and nothing else.
//
// The arm that prints the partial refund returns before the arm that prints what
// is owed, so the queue's cap never reached the card: the seller was told that
// refund was done while a second one waited to be sent, in the colour the file
// reserves for a refund that is over. Both facts can sit on one row - a partial
// refund settles without touching `refundStatus` (order-refund-record.ts:1337-1345),
// and the queue writes its cap beside it.
//
// So that arm now carries both: the words the owed arm uses, the same `owed`
// figure from the same reader, and the attention colour. The cases below hold it
// to all three, and hold the shapes that must not change.
import { orderPaymentSummary } from "apps/seller-ui/src/shared/utils/order-payment-summary";
import { orderStatusLabel } from "@packages/utils/order-status";

const label = orderStatusLabel("Cancelled");

// 500.00 paid, 150.00 settled back, 200.00 queued for the rest of it.
const partRefundedWithAnotherQueued = {
  status: "Cancelled",
  total: 500,
  refundStatus: "pending",
  refundedMinor: null,
  refundSettledMinor: 15000,
  refundOwedMinor: 20000,
  // The drift marker the card's row type requires; no drift on this row.
  refundUnattributedAt: null,
};

describe("the seller's payment block, on a partly refunded order", () => {
  it("says a second refund is waiting, and prints what is left of it", () => {
    const summary = orderPaymentSummary(partRefundedWithAnotherQueued, false);
    expect(summary.statusText).toBe(`${label}, partly refunded, another refund requested`);
    expect(summary.owed).toBe(200);
    expect(summary.tone).toBe("attention");
    expect(summary.note).toBe(
      "A second refund on this order has not been sent yet, so it is not counted as money returned.",
    );
    // The two figures the card already printed are untouched.
    expect(summary.refunded).toBe(150);
    expect(summary.net).toBe(350);
  });

  it("keeps the plain words and the closed colour when nothing else is queued", () => {
    const summary = orderPaymentSummary(
      { ...partRefundedWithAnotherQueued, refundStatus: null, refundOwedMinor: null },
      false,
    );
    expect(summary.statusText).toBe(`${label}, partly refunded`);
    expect(summary.tone).toBe("closed");
    expect(summary.owed).toBeUndefined();
    expect(summary.note).toBeUndefined();
  });

  it("prices nothing on an order the provider refunded in full", () => {
    const summary = orderPaymentSummary(
      {
        status: "Cancelled",
        total: 500,
        refundStatus: "refunded",
        refundedMinor: 50000,
        refundSettledMinor: 50000,
        refundOwedMinor: 20000,
        refundUnattributedAt: null,
      },
      false,
    );
    expect(summary.statusText).toBe("Refunded in full");
    expect(summary.owed).toBeUndefined();
    expect(summary.tone).toBe("closed");
    expect(summary.note).toBeUndefined();
  });

  it("clamps the figure to what the order still has left", () => {
    const summary = orderPaymentSummary(
      { ...partRefundedWithAnotherQueued, refundOwedMinor: 50000 },
      false,
    );
    expect(summary.owed).toBe(350);
    expect(summary.tone).toBe("attention");
    expect(summary.statusText).toBe(`${label}, partly refunded, another refund requested`);
  });

  it("prices the whole cap when the row records no settled figure", () => {
    // The shape the open row about hand payouts describes: nothing on the row says
    // how much already went back, so the reader can only answer with the cap. The
    // card says the cap, in the owed arm's own words, and this is where it says it.
    const summary = orderPaymentSummary(
      {
        status: "Cancelled",
        total: 500,
        refundStatus: "pending",
        refundedMinor: null,
        refundSettledMinor: null,
        refundOwedMinor: 20000,
        refundUnattributedAt: null,
      },
      false,
    );
    expect(summary.statusText).toBe(`${label}, refund requested`);
    expect(summary.owed).toBe(200);
    expect(summary.tone).toBe("attention");
    expect(summary.refunded).toBeUndefined();
  });
});

// One refund, one word, on the card and in the list.
//
// The row was filed because the admin order detail printed "Order status: Refund by hand" 72px above
// a "Refund:" row that said "Refund refused" for the same fact, and the orders list said "Refund
// refused" too. The list derives the state with `refundStatusOf`, whose `manual_refused` arm reads
// the refusal stamp; the headline was built from a projection that carried the `refundFailed` flag
// but not the stamp, so it stopped at `manual` and printed the by-hand word.
//
// So the assertion is a COMPARISON, not two expected strings: the two readers are asked the same
// question and must answer the same word. One expected word is pinned beside it, because a
// comparison alone is satisfied by two readers that agree on the wrong word.
import { readHeadlineForOrder } from "../../packages/utils/order-headline-for-order";
import { refundLabelFor } from "../../packages/utils/refund-copy";
import { refundStatusOf } from "../../packages/utils/refund-status";

const orderWith = (extra: Record<string, unknown> = {}) => ({
  id: "o1",
  status: "Cancelled",
  deliveryStatus: "Ordered",
  total: 300_00,
  paymentMethod: "card",
  refundedMinor: 90_00,
  refundSettledMinor: 90_00,
  ...extra,
});

const listWord = (order: any) => refundLabelFor(refundStatusOf(order) as any);
const cardWord = (order: any, refundCase: any = null) =>
  (readHeadlineForOrder(order, null, refundCase, false) as any).label;

describe("the refund word on the card and in the list", () => {
  it("says the same word for a row the provider refused", () => {
    const order = orderWith({ refundStatus: "manual", refundProviderRefusedAt: new Date("2026-12-01T00:00:00Z") });

    // The word itself, so agreement on the wrong word cannot pass: the attempt was made and refused,
    // and that is the news on this row.
    expect(listWord(order)).toBe("Refund refused");
    expect(cardWord(order)).toBe(listWord(order));
  });

  it("says the same word for a hand refund that is still waiting", () => {
    const order = orderWith({ refundStatus: "manual_pending" });

    expect(listWord(order)).toBe("Refund by hand");
    expect(cardWord(order)).toBe(listWord(order));
  });

  it("says the same word for a plain card refund in flight", () => {
    const order = orderWith({ refundStatus: "pending", refundedMinor: 0, refundSettledMinor: 0 });

    expect(cardWord(order)).toBe(listWord(order));
  });

  it("says the same word when the case behind the row answered failed", () => {
    // The other road to `refundFailed`: a case's own `failed` answer, with no stamp on the order.
    // Both readers see only the row here, so both keep the by-hand word - the point is that they
    // agree, not that the word is the refusal one.
    const order = orderWith({ refundStatus: "manual" });
    const refundCase = { refundStatus: "failed", decisionOutcome: null, decidedAt: null, reasonCode: null };

    expect(cardWord(order, refundCase)).toBe(listWord(order));
  });
});

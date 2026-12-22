// A cash-on-delivery order never took money through the platform, so a refund fact on its row is
// not proof that it did.
//
// The label's rule is "a refund is proof the order took money", which is right for a card order: a
// refund means a charge existed. On cash on delivery it is false - the dispute-cancel path writes
// `refundStatus: "manual"` on a row whose cash sits with the seller - and the shortcut printed
// "Total Paid:" over money nobody took. The cash guard asks the caller's answer instead.
//
// The predicate in `refundIsOnRecord` is untouched: it answers "is there a refund fact", which is
// still true on these rows, and a spec pins it.
import { orderTotalLabel, refundIsOnRecord } from "../../packages/utils/order-total-label";

const cash = (over: Record<string, any> = {}) => ({
  status: "Cancelled",
  total: 500,
  paymentMethod: "Cash on delivery",
  refundStatus: "manual",
  ...over,
});

const card = (over: Record<string, any> = {}) => ({
  status: "Cancelled",
  total: 500,
  paymentMethod: "Credit Card",
  refundStatus: "manual",
  ...over,
});

describe("the total label on a cash-on-delivery order", () => {
  it("does not say Total Paid over a refund recorded on cash nobody took", () => {
    expect(refundIsOnRecord(cash())).toBe(true);
    expect(orderTotalLabel(cash(), false)).toBe("Order total:");
  });

  it("still says Total Paid once the cash was collected", () => {
    expect(orderTotalLabel(cash({ status: "Paid" }), true)).toBe("Total Paid:");
  });

  it("keeps the refund shortcut on a card order, where a refund means a charge existed", () => {
    expect(orderTotalLabel(card(), false)).toBe("Total Paid:");
  });

  // The settled STATUS without the settled figure, which is the other form the same fact takes on
  // this row. Pinned because the term is right for a reason a test had not yet stated: the writers
  // say no order-level value means money moved except `refunded` (the one settled value that is not
  // it, `manual_settled`, is a case column and never written to the order).
  it("says Total Paid when the row's status is refunded and no settled figure is set", () => {
    const row = cash({ refundStatus: "refunded", refundSettledMinor: null });
    expect(refundIsOnRecord(row)).toBe(true);
    expect(orderTotalLabel(row, false)).toBe("Total Paid:");
  });

  it("leaves a cash row with no refund fact to the caller's answer", () => {
    expect(orderTotalLabel({ status: "Pending", total: 500, paymentMethod: "Cash on delivery" }, false)).toBe("Order total:");
    expect(orderTotalLabel({ status: "Paid", total: 500, paymentMethod: "Cash on delivery" }, true)).toBe("Total Paid:");
  });
});

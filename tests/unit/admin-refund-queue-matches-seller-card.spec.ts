// Row 1275: the admin's refund queue and the seller's order card name one figure.
//
// Both screens answer the same question - what is still to be sent on this order -
// and both read it from `refundOwedOf`. Nothing tied them together, so the queue
// could have gone on deriving the amount its own way and a seller and an operator
// could have read two numbers for one order with no test to notice.
//
// The shapes below are the ones the queue's own query returns: a refund in a queue
// state, with the cap the queue recorded and whatever has settled since. Where the
// two screens name a figure it is the same figure, and where one declines to name
// one the other declines too.
//
// This could not have been green before the row 1271 fix landed. The card's partly
// refunded arm returned before the owed figure was built, so on every partly
// refunded row the queue named a figure and the card named none - admin 200, card
// silent - and a tie written then would have had to leave those rows out to pass.
import { refundOutstanding } from "apps/admin-ui/src/utils/refund-queue";
import { orderPaymentSummary } from "apps/seller-ui/src/shared/utils/order-payment-summary";

const queueRows = [
  // cap recorded, part of it settled since the row was queued
  { total: 500, refundStatus: "pending", refundedMinor: null, refundUnattributedAt: null, refundOwedMinor: 20000, refundSettledMinor: 15000 },
  // cap recorded, nothing settled
  { total: 500, refundStatus: "pending", refundedMinor: null, refundUnattributedAt: null, refundOwedMinor: 20000, refundSettledMinor: null },
  // the same cap on a manual row
  { total: 300, refundStatus: "manual", refundedMinor: null, refundUnattributedAt: null, refundOwedMinor: 30000, refundSettledMinor: 10000 },
  // a cap larger than the sale: both clamp to what the buyer actually paid
  { total: 300, refundStatus: "pending", refundedMinor: null, refundUnattributedAt: null, refundOwedMinor: 50000, refundSettledMinor: null },
  // a hand refund the provider refused, part settled
  { total: 500, refundStatus: "manual_pending", refundedMinor: null, refundUnattributedAt: null, refundOwedMinor: 20000, refundSettledMinor: 15000 },
  // everything already back
  { total: 500, refundStatus: "manual", refundedMinor: null, refundUnattributedAt: null, refundOwedMinor: 20000, refundSettledMinor: 20000 },
];

describe("the refund queue's figure and the seller card's figure", () => {
  it("are the same number for every row the queue holds", () => {
    for (const row of queueRows) {
      const admin = refundOutstanding({ id: "o", ...row });
      const seller = orderPaymentSummary({ status: "Paid", ...row }, false);
      expect({ row, admin }).toEqual({ row, admin: seller.owed });
    }
  });

  it("agree that a row with no cap recorded names no figure", () => {
    const row = {
      total: 500,
      refundStatus: "pending",
      refundOwedMinor: null,
      refundSettledMinor: null,
      refundedMinor: null,
      refundUnattributedAt: null,
    };
    expect(refundOutstanding({ id: "o", ...row })).toBeNull();
    expect(orderPaymentSummary({ status: "Paid", ...row }, false).owed).toBeUndefined();
  });

  it("agree that a refunded order has nothing left to send", () => {
    const row = {
      total: 500,
      refundStatus: "refunded",
      refundedMinor: 50000,
      refundOwedMinor: 20000,
      refundSettledMinor: 50000,
      refundUnattributedAt: null,
    };
    // The queue says zero rather than "no amount recorded", because the row does
    // carry a cap; the card says nothing at all. Neither offers an amount to send.
    expect(refundOutstanding({ id: "o", ...row })).toBe(0);
    expect(orderPaymentSummary({ status: "Paid", ...row }, false).owed).toBeUndefined();
  });
});

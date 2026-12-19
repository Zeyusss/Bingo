// The other half of the attribution's deliberate gap.
//
// The unattributed-refund attribution moves money and leaves `refundStatus` alone, because no word in
// the vocabulary is true for a row whose money moved by hand in an amount that may be part of the
// total. That is only safe if the readers which ask "has this order been refunded" answer from the
// figures rather than from the column - otherwise the gap is a lie rather than an omission.
//
// This case holds the reader that answers that question for the money decisions: `hasRefundOnRecord`,
// which the cancel and expiry paths use to refuse paying a second time. It is asked the attribution's
// own shape: figures set, status empty. (`refundIsOnRecord` in packages/utils/order-total-label.ts
// answers the same way for the total label; it is not on master yet, so this case does not depend on
// it - when it lands, the same two shapes belong in it.)
import { hasRefundOnRecord } from "../../apps/order-service/src/utils/refund-on-record";

// What the attribution leaves behind: the committed figure, the settled marker, no status word.
const afterAttribution = {
  refundStatus: null,
  refundedMinor: 10000,
  refundSettledMinor: 10000,
  refundOwedMinor: null,
  refundUnattributedAt: null,
  chargebackLostAt: null,
  refundCaseStatus: null,
};

it("answers 'refunded' from the figures when the status column is empty", () => {
  expect(hasRefundOnRecord(afterAttribution)).toBe(true);
});

it("still answers no on a row with nothing on it, so the answer is the figures and not a constant", () => {
  const nothing = {
    refundStatus: null,
    refundedMinor: null,
    refundSettledMinor: null,
    refundOwedMinor: null,
    refundUnattributedAt: null,
    chargebackLostAt: null,
    refundCaseStatus: null,
  };
  expect(hasRefundOnRecord(nothing)).toBe(false);
});

// The shape neither reader covers, measured rather than assumed: the settled marker alone, with no
// committed figure and no status. `hasRefundOnRecord` does not read the marker, so it answers no.
// That is worth knowing rather than asserting either way - a row like this would be one where money
// moved and the guard against paying twice would not see it. No writer produces it today (the
// attribution and the provider allocation both set the committed figure in the same write), so this
// records the edge rather than claiming a defect.
it("does not answer from the settled marker alone", () => {
  const markerOnly = { ...afterAttribution, refundedMinor: null, refundSettledMinor: 10000 };
  expect(hasRefundOnRecord(markerOnly)).toBe(false);
});

it("answers yes for a case status the ledger decides the payer of, with no figure on the row", () => {
  // `manual_settled` is written on order_cases, by three writers, and two of them paid nobody -
  // the lost-chargeback close and the provider-paid close. It is a refund on the record either
  // way: nothing more may be decided on that money. The answer used to come from a special case
  // in `hasRefundOnRecord`; it now comes from the decided list, and this case holds the answer
  // so the deletion of that special case cannot quietly turn the word into "no refund".
  expect(hasRefundOnRecord({ refundStatus: "manual_settled" })).toBe(true);
  // And the payer is not this reader's question: the word says a refund is on the record, and
  // the ledger says who sent it. That separation is why one word can serve three writers.
  expect(hasRefundOnRecord({ refundStatus: "manual_settled", refundedMinor: 0, refundOwedMinor: 0 })).toBe(true);
});

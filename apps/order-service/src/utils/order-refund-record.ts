// What an order records about a refund, in one place.
//
// Two fields, because two different questions are asked of them: refundStatus
// says what happened to the money, and refundedMinor says how much of the order
// has been committed to a refund. The case decision caps itself at the order
// total minus refundedMinor, so a path that refunds without writing it lets a
// later decision pay the buyer the whole order a second time. Every refunding
// path therefore writes both, through this function.

/** An order's total in minor units, the unit the ledger, the provider and a case decision use. */
export const orderTotalMinor = (total?: number | null): number =>
  Math.round(Number(total ?? 0) * 100);

/**
 * The refund fields to write on an order whose full amount was handed back, or
 * is on its way. `refunded` is the provider's answer, not a guess: a refund it
 * accepted but has not settled is "pending", which the reconciliation job keeps
 * checking.
 */
export const refundRecord = (refunded: boolean, total?: number | null) => ({
  refundStatus: refunded ? "refunded" : "pending",
  refundedMinor: orderTotalMinor(total),
});

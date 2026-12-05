// What an order records about a refund, in one place.
//
// Two fields, because two different questions are asked of them: refundStatus
// says what happened to the money, and refundedMinor says how much of the order
// has been committed to a refund. The case decision caps itself at the order
// total minus refundedMinor, so a path that refunds without writing it lets a
// later decision pay the buyer the whole order a second time.
//
// Most paths write both through this function. Two write the pair themselves and
// are filled in by the refund reconciliation job if they miss, so they self-heal:
// the delivery-dispute cancellation and the out-of-stock webhook, both of which
// leave "pending" behind for that job. The Stripe charge.refunded webhook is the
// exception that has to be right first time, because no job revisits an order it
// marks: it writes refundedMinor from charge.amount_refunded directly.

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

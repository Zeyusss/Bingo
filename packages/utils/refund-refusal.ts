// Whether the provider refused this order's refund, as a claim about NOW.
//
// `refundProviderRefusedAt` is an attempt record: the provider answered and said it would not send
// this refund. That stays true after the money is paid back another way, so the column is history
// and never a statement about the refund's current state. Measured, not assumed: a
// `settle-pending-refund` pass over a stamped row writes
// `{ refundStatus: "refunded", refundedMinor, refundOwedMinor: null, refundSettledMinor: {increment} }`
// with no `refundProviderRefusedAt` key at all, and the only writer that clears the stamp is the
// cancel door's own `refundRecord`, on its non-refusal arms.
//
// So the stamp alone is not the answer. A refusal is written with `refundStatus: "manual"`, and a
// row that has moved off `manual` has had its money dealt with - by a provider confirm, by a hand
// settle, by a case - and the stamp is no longer a claim about the refund. This function is the one
// place that pairs the two facts.
//
// READ THE COLUMN THROUGH HERE. This is the only supported way to ask the question: a reader that
// names `refundProviderRefusedAt` directly gets history, and on a row that was refunded afterwards
// it will say "the provider refused" over money that has gone back. The admin list's line
// (`operatorRefundCaveatOf`) and the order headline's `refundFailed` both ask this.
//
// The gate is the status a refusal leaves behind, not a list of the states that count as "dealt
// with": `manual_pending` is a hand payout already queued, and its own sentence says the money is
// still owed, so the refusal line there would be a second answer to a question already answered.
export const providerRefusedRefund = (
  order: { refundProviderRefusedAt?: unknown; refundStatus?: unknown } | null | undefined,
): boolean => Boolean(order?.refundProviderRefusedAt) && String(order?.refundStatus ?? "") === "manual";

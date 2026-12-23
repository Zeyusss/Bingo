// Whether the provider refused this order's refund, as a claim about NOW.
//
// `refundProviderRefusedAt` is an attempt record: the provider answered and said it would not send
// this refund. That stays true after the money is paid back another way, so the column is history
// and never a statement about the refund's current state. Measured, not assumed: a
// `settle-pending-refund` pass over a stamped row writes
// `{ refundStatus: "refunded", refundedMinor, refundOwedMinor: null, refundSettledMinor: {increment} }`
// with no `refundProviderRefusedAt` key at all. Five sites can still write the column null, and they
// are named here so the number can be re-read rather than trusted: orders.ts:3039 (with
// `watchedByTheJob ? "pending" : "manual"`), orders.ts:6486 (`refundRefusedByProvider ? new Date() :
// null`, the cancel door's own record), orders.ts:8867 (with `refundStatus: null`), orders.ts:9967
// (with `manual` at :9962) and case-decision.ts:2559 (with `manual` at :2553). Before this pass's
// three hand-overs stopped clearing, there were eight; the hand-off is one of the three that stopped,
// not a special case beside them.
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

/**
 * The stamp as the row carries it, for a caller that has to tell a row it arrived on from one it is
 * writing the first stamp on.
 *
 * Not a claim about the refund's state - that is `providerRefusedRefund` above, which pairs the stamp
 * with the status. This is the record itself, read in the one other place that needs it: the day-long
 * hand-over in `settle-pending-refund`, which writes `manual` and must not clear a stamp the row
 * arrived with. Clearing it there is how a refused refund reached a person with the note "nobody could
 * confirm it for more than a day" and no record that the provider had answered.
 *
 * It lives here so the column is still read in one module: a caller that wants the stamp names this,
 * and the source pin in `provider-refused-refund-reader.spec.ts` keeps every other file off it.
 */
export const refusalStampOf = (
  order: { refundProviderRefusedAt?: Date | string | null } | null | undefined,
): Date | string | null => order?.refundProviderRefusedAt ?? null;

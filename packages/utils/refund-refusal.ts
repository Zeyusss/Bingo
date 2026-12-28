// Whether the provider refused this order's refund, as a claim about NOW.
//
// `refundProviderRefusedAt` is an attempt record, and a refused SEND always writes one - the cancel
// door's and the dispute route's arms alike - as does the sweep's refused check (its permanent-read
// arm). The cancel door's own refused check is the one arm that writes no stamp: nothing was sent, so
// there is no attempt to record, and it says `refused_check` on the kind column alone. That asymmetry
// is why this module has two questions - `providerRefusedRefund` for the buyer's "did the provider
// refuse this refund", and `providerRefusalOf` for the operator's "will anything automatic send it" -
// and why the kind column, not the stamp, is what tells the two refusals apart. The stamp stays true
// after the money is paid back another way, so the column is history and never a statement about the
// refund's current state. Measured, not assumed: a `settle-pending-refund` pass over a stamped row
// writes `{ refundStatus: "refunded", refundedMinor, refundOwedMinor: null, refundSettledMinor:
// {increment} }` with no `refundProviderRefusedAt` key at all.
//
// Six sites can still write the column null, and they are named here so the number can be re-read
// rather than trusted: orders.ts:3173 (with `watchedByTheJob ? "pending" : "manual"`), orders.ts:6813
// (`refundRefusedByProvider ? new Date() : null`, the dispute route's own record), orders.ts:9567
// (with `refundStatus: null`), orders.ts:10317 (the cancel door's refused check, which writes the kind
// and no stamp), orders.ts:10954 and its two return arms (with `manual`) and case-decision.ts:2674
// (with `manual`). Before this pass's three hand-overs stopped clearing, there were eight; the
// hand-off is one of the three that stopped, not a special case beside them.
//
// EVERY WRITE THAT DECIDES THE STAMP'S FATE DECIDES THE KIND'S. The two columns are one fact, and the
// kind is read first (`providerRefusalOf`), so a write that clears the stamp and leaves the kind
// behind answers "the provider refused this" on a row it has just decided nobody refused. That is
// `check-refund-status-one-writer.js`'s RS5, which holds the pairing at every write rather than at
// the arms someone remembered.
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
  order: {
    refundProviderRefusedAt?: unknown;
    refundStatus?: unknown;
    refundRefusalKind?: unknown;
  } | null | undefined,
): boolean =>
  Boolean(order?.refundProviderRefusedAt) &&
  String(order?.refundStatus ?? "") === "manual" &&
  // A refused CHECK writes a stamp too - the sweep's permanent-read arm - and the buyer must not be
  // told a send was refused when none was made. The kind tells the two apart; a row written before
  // the column existed carries null and keeps the refusal sentence it always had, because on those
  // rows the stamp was the cancel door's and it meant a send.
  refundRefusalKindOf(order) !== "refused_check";

/**
 * WHICH refusal the row carries, for a reader that must act on either one.
 *
 * `providerRefusedRefund` answers the buyer's question - may I say the provider refused this refund -
 * and a refused CHECK is not that, because no send was made. An operator's question is different: the
 * provider answered that it will not send this refund, or it answered that it will not be read, and in
 * both cases nothing automatic will send it now and somebody has to look at the dashboard before
 * paying by hand. Both refusals belong to that answer, and answering only one of them is how a
 * refused-check row reached an operator with a pay button and no warning.
 *
 * A row with no kind is answered from the stamp: before the kind existed the stamp meant a refused
 * send, so that is what an old stamped row is.
 */
export const providerRefusalOf = (
  order: {
    refundProviderRefusedAt?: unknown;
    refundStatus?: unknown;
    refundRefusalKind?: unknown;
  } | null | undefined,
): RefundRefusalKind | null => {
  const kind = refundRefusalKindOf(order);
  if (kind) return kind;
  return Boolean(order?.refundProviderRefusedAt) && String(order?.refundStatus ?? "") === "manual"
    ? "refused_send"
    : null;
};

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

/**
 * WHICH refusal the provider gave, as a positive fact on the row.
 *
 * The stamp cannot answer this question. It is written by BOTH refusals - the cancel door's refused
 * send and the sweep's refused check - so its presence says "the provider refused something" and its
 * absence says nothing about which. This column is written by both refusal arms from the cut that
 * introduced it onward, and left null otherwise - with one limit that has to be said rather than
 * implied: a row written before that cut carries null whatever happened on it, so null means "no
 * refusal recorded here", not "no refusal". That is why `providerRefusalOf` answers `refused_send`
 * for a stamped row with no kind: before the column, a stamp was a refused send.
 *
 * It is the only supported reader of the column, for the same reason `providerRefusedRefund` is the
 * only reader of the stamp - a caller that names the column directly gets whatever a future writer
 * puts there.
 */
export type RefundRefusalKind = "refused_check" | "refused_send";

export const refundRefusalKindOf = (
  order: { refundRefusalKind?: unknown } | null | undefined,
): RefundRefusalKind | null => {
  const kind = order?.refundRefusalKind;
  return kind === "refused_check" || kind === "refused_send" ? kind : null;
};

// Whether a buyer's cancel is refused because of the order's refund state.
//
// One rule, two readers, and the reason it lives here: the buyer's card decided whether to
// draw the Cancel button from its own list of money-outcome kinds, and the route refused from
// `order.refundStatus != null`. Two descriptions of one rule drift the moment a state is added
// to either, and the shape of the drift is a button that always comes back 409 - which is what
// row 2101 was: a fully refunded order offered a Cancel that the route refused, and every
// refund_pending, manual, unverified and failed row with it.
//
// So the card asks this question instead of naming kinds, and the route asks the same one. A
// refund state that is set means the claim the cancel takes would overwrite it: the claim sets
// refundStatus to "pending", a refund is issued, and on a dispute the bank takes the money back
// too. That is why any non-null status refuses, not a list of the ones that look dangerous.
export const refundStateRefusesCancel = (refundStatus: string | null | undefined): boolean =>
  refundStatus != null;

/**
 * Whether money has already gone back on this order, in the columns or in its own log.
 *
 * The rule above asks the row's status. That is not the only place a refund lives, and both of
 * the other places are offered a cancel today:
 *
 * - The settled figure. An order whose partial refund has settled keeps no refund status - a
 *   partial leaves the rest of the order standing - so `refundStatus` is null while
 *   `refundSettledMinor` says money came back. Live on a clone of ORD-1205's row (500.00 EGP,
 *   `refundedMinor: 15000`, `refundSettledMinor: 15000`, no status): the page offered Cancel
 *   Order above "Partially refunded / 150.00 EGP of 500.00 EGP has been refunded", the route
 *   answered 200, and it asked the provider for the order's whole total - a second refund on
 *   money the provider may already have sent, because the provider's refund was not necessarily
 *   recorded under this order's key.
 * - The log. A `refund_settled` event folds to moneyState `partly_refunded` (or `refunded` when
 *   the event said the whole payment came back) while the columns hold nothing at all, because
 *   the event predates `amountMinor` (row 1981: 80.00 EGP, `refundedMinor` and
 *   `refundSettledMinor` empty, the refund only in the log).
 *
 * Both are "money has come back on this order", which is the fact this cancellation cannot
 * price: the claim records the order total less the committed figure, and the provider request
 * asks for the order total. On the settled-partial row the recorded remainder is right and the
 * provider request is not; on the amountless row neither is, because the part that came back
 * cannot be priced at all. So the door is closed for both, and a person settles it - the same
 * answer the status guard above gives every recorded refund, and the same answer
 * `caseHandRefundPrice` gives a row it cannot prove.
 *
 * The two facts are the ones the buyer's page carries (`refundSettledMinor` and the fold's
 * `moneyState`), and not `refundedMinor`: the page's payload does not carry the committed
 * figure, and a rule the page cannot ask is a button that comes back 409 - the drift this file
 * exists to prevent (row 2101). No writer commits a refund without writing the status beside
 * it, so a committed figure with nothing settled is already refused by the rule above.
 */
export type CancelRefundRecord = {
  refundSettledMinor?: number | null;
  /** The money state the order's own log folds to, from `orderStateForScreen`. */
  moneyState?: string | null;
};

export const refundOnRecordRefusesCancel = (order: CancelRefundRecord): boolean =>
  Math.round(Number(order.refundSettledMinor ?? 0)) > 0 ||
  order.moneyState === "partly_refunded" ||
  order.moneyState === "refunded";

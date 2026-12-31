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
// too. That is why a state that could still move money, or one that already did, refuses - and
// not a list of the ones that look dangerous.
//
// "failed" is the one state that is neither (row 1462). The refund paths write it when the
// provider answered no, or when nothing was ever sent: an attempt that produced no money. A paid
// order whose last attempt failed could not be cancelled at all - the door refused it as though a
// refund were in the refund path, and the claim's own arm (`unset("refundStatus")`) matched only
// an absent field, so the operator holding a row the buyer was waiting on had no way to close it.
// The cancellation's own write replaces the state with "pending" and queues the refund this door
// then performs, which is exactly what a failed attempt leaves owing.
//
// The list is of the states that produced nothing, not of the ones that refuse: a state nobody
// has written yet refuses until someone says it is safe, which is the direction this question has
// to fail in.
export const REFUND_STATES_THAT_PRODUCED_NO_MONEY: ReadonlySet<string> = new Set(["failed"]);

export const refundStateRefusesCancel = (refundStatus: string | null | undefined): boolean => {
  // Absent is the only thing that passes without a word said. A stored empty string is a status
  // nobody wrote and refuses: `Boolean(refundStatus)` answers false there, and the route would
  // then cancel an order that carries a stored status and refund over it (the case in
  // buyer-cancel-gate.spec.tsx pins this).
  if (refundStatus === null || refundStatus === undefined) return false;
  const state = String(refundStatus).trim().toLowerCase();
  return !REFUND_STATES_THAT_PRODUCED_NO_MONEY.has(state);
};

/**
 * The same rule as a filter, for the claim that cancels the order.
 *
 * The cancellation's shared arms asked `unset("refundStatus")`, which matches null and absent
 * only - so the door above and the write below disagreed about a `failed` row the moment the door
 * started admitting one, and the claim would have refused it with nothing said. One rule, two
 * readers, including the reader that writes.
 *
 * An unknown state is left out of the OR on purpose: it refuses here as it refuses above.
 */
export const refundStateAllowsCancelWhere = () => ({
  OR: [
    { refundStatus: null },
    { refundStatus: { isSet: false } },
    ...[...REFUND_STATES_THAT_PRODUCED_NO_MONEY].map((state) => ({ refundStatus: state })),
  ],
});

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
 * Both are "money has come back on this order". What this cancellation can price is the
 * remainder: the claim records the order total less the committed figure, and the provider
 * request asks for the order total. Where that remainder is zero the committed figure already
 * covers the order, so there is nothing left for the claim to misprice and the cancel is the
 * buyer's - the row that taught this is a 300.00 order committed to a 300.00 refund with 200.00
 * of it settled, where the claim queues a cap of 0 and the case that pins it is
 * hand-settle-double-pay.spec.ts. Where the remainder is positive the claim would price a payout
 * on money part of which has already gone back: on the settled-partial row the recorded
 * remainder is right and the provider request is not, and on the amountless row neither is,
 * because the part that came back cannot be priced at all. Those are refused, and a person
 * settles it - the same answer the status guard above gives every recorded refund, and the same
 * answer `caseHandRefundPrice` gives a row it cannot prove.
 *
 * So the rule asks two questions rather than one: has money come back, and is there a remainder
 * left for the claim to price. A guard that stopped at the first question refused a cancel the
 * buyer was entitled to on the row above, where the arithmetic was already complete.
 *
 * The route prices the remainder because it holds the row. The buyer's page does not: its
 * payload carries the settled figure and deliberately not the committed one, because that figure
 * counts a decision's reservation and a pending payout would read on the buyer's page as money
 * already returned (order-detail-buyer-refund-view.spec.ts pins it). So the page answers the
 * second question with "cannot say", and that answer refuses - the unknown side is the side that
 * cannot be shown to be safe, and a card that hides a cancel the door would allow is the one
 * disagreement this rule tolerates, beside the chargeback-lost row the card already hides.
 */
/**
 * Whether the order's own log already ends it, which no column can override.
 *
 * `orders.status` is a projection, and the writers that move it have not always moved the log
 * with it: the row that taught this carries `status: "Paid"` over a log whose third event is
 * `cancelled`. A cancel that trusts the column on that row appends a second cancellation, puts
 * the units back on the shelf twice, and - on a cash order - queues a refund obligation for
 * cash nobody ever collected. The log is the authority on whether the order is over, so every
 * reader asks it through this function: the buyer's card from the state its payload already
 * carries, the buyer-cancel route from the same fold every screen uses, and the two delivery
 * routes - the ship gate and the reverse step - from the head they already read. It is a
 * function rather than an expression at each site for that reason: a second condition added
 * here has to reach all four, and an inlined copy would keep answering the old question.
 *
 * It answers from the fold rather than from a scan for one event kind because a cancellation
 * is not one kind: `isCancellationEvent` covers the refusal and the close as well, and the
 * fold is where that list already lives.
 */
export const cancelledInLogRefusesCancel = (
  state: { wasCancelled?: boolean | null } | null | undefined,
): boolean => state?.wasCancelled === true;

/**
 * The two facts the buyer's page carries about the money that came back.
 *
 * Its payload has no total and no committed figure: `refundedMinor` counts a decision's
 * reservation, and printing it on the buyer's page would read as money already returned
 * (`order-detail-buyer-refund-view.spec.ts` pins that). So the page's question is this pair and
 * nothing more, and it is a question of its own rather than a half-filled version of the route's.
 */
export type RefundSettledForThePage = {
  refundSettledMinor?: number | null;
  /** The money state the order's own log folds to, from `orderStateForScreen`. */
  moneyState?: string | null;
};

export type CancelRefundRecord = RefundSettledForThePage & {
  /**
   * Required for the reason `totalMinor` is: this record is handed to `outstandingRefundMinor`, which
   * will not read a row it cannot get the settled figure from (row 4390). Optional here would be the
   * trap one level up - the predicate would compile and answer the total.
   */
  refundSettledMinor: number | null;
  /**
   * The order's total in minor units, and what the row has already committed to refund. The
   * claim prices its remainder as the first less the second, so these two are what say whether
   * a remainder is left to price at all.
   *
   * Required, and that is the point: the buyer's page called this predicate with neither of them
   * and was answered by the `!Number.isFinite` arm below - an arm written for a caller that
   * forgot, doing duty as the page's whole answer. A caller that does not hold the row cannot
   * call this at all now; the page asks `refundSettledRefusesCancel` instead.
   */
  totalMinor: number | null | undefined;
  refundedMinor: number | null | undefined;
  /**
   * What the buyer's bank returned directly on a lost chargeback, in minor units, or null when no
   * loss is recorded. Required for the reason `refundSettledMinor` is: the buyer already holds this
   * money, and a caller that leaves it out would be answered with a remainder that overstates what
   * is owed by exactly the bank's part.
   */
  chargebackLostMinor: number | null;
};

/**
 * Whether a cancellation has nothing left to send, and so writes no refund record at all.
 *
 * Two things, not one. The door refuses any order that already carries a refund status
 * (`orders.ts:7840`, `refundStateRefusesCancel`), so today this arm only runs on a statusless row.
 * The status test is here because a relaxation of that refusal would hand this arm a
 * `manual_pending` row, and writing no record on such a row would drop it out of the queue - the
 * queue selects `manual` and `manual_pending` - and leave the debt it carries invisible, since the
 * committed figure is the debt and the cap is only a routing figure.
 *
 * That is the harm the status test prevents: not a task nobody should do, but a debt nobody can
 * see. The cap is a routing figure and `refundPayoutPrice` falls through to the committed figure,
 * so clearing a cap cannot clear a debt.
 */
export const nothingLeftToSend = (
  order: { refundStatus?: string | null },
  priced: { owedMinor: number | null },
): boolean =>
  (order.refundStatus ?? null) === null &&
  (priced.owedMinor === null || !isSendableRefundMinor(priced.owedMinor));

/**
 * Whether money has already come back on this order, which the buyer's page can answer and the
 * route's remainder question cannot.
 *
 * The page refuses on this answer, and the refusal is the one disagreement this rule tolerates:
 * a card that hides a cancel the door would allow, because it cannot show the remainder is zero.
 * It is named for what it asks rather than left as a call into the fuller predicate with half its
 * inputs, which is what it was, and which worked only because that predicate fails closed.
 */
export const refundSettledRefusesCancel = (order: RefundSettledForThePage): boolean =>
  Math.round(Number(order.refundSettledMinor ?? 0)) > 0 ||
  order.moneyState === "partly_refunded" ||
  order.moneyState === "refunded";

export const refundOnRecordRefusesCancel = (order: CancelRefundRecord): boolean => {
  if (!refundSettledRefusesCancel(order)) return false;
  const totalMinor = Math.round(Number(order.totalMinor ?? Number.NaN));
  const committedMinor = Math.round(Number(order.refundedMinor ?? 0));
  // A row whose total cannot be priced cannot show the remainder is zero, so it refuses. That is
  // about the row now, not about a caller: the type above makes a caller that holds no total
  // unable to call this at all.
  if (!Number.isFinite(totalMinor)) return true;
  // Nothing left to send: the money that came back already covers the order, so a cancel here
  // would ask the provider for a refund of zero. That is not a cancellation this door performs.
  if (outstandingRefundMinor(order) === 0) return true;
  return Math.max(0, totalMinor - committedMinor) > 0;
};

/**
 * What the buyer is still owed: the order total less the money that actually went back, whether it
 * went back through us (`refundSettledMinor`) or directly from the buyer's bank on a lost chargeback
 * (`chargebackLostMinor`).
 *
 * This is the figure a refund request may ask the provider to move, and it is not the figure the
 * claim records as its cap. The cap is the total less what the row has COMMITTED (`refundedMinor`,
 * reservations included), so a row with 300.00 committed and 200.00 settled has a cap of 0 while
 * 100.00 is still owed. Asking the provider for the total, or for the cap, is wrong in opposite
 * directions on that row: the total asks for money the buyer already has back, and the cap asks
 * for nothing while 100.00 is outstanding.
 *
 * The fold answers when the columns cannot: `moneyState` "refunded" means the whole payment came
 * back, whatever the settled column records, so nothing is owed.
 *
 * That short-circuit is asserted on its own in `order-state-fold.spec.ts` (row 4390), because the
 * case that first exercised this function on a fold state passed for the wrong reason: the state
 * carried no settled column at all, so the absent field produced 0 and the short-circuit was never
 * what answered.
 */
export const outstandingRefundMinor = (order: {
  totalMinor?: number | null;
  /**
   * What the buyer's bank returned directly on a lost chargeback, and REQUIRED for the reason
   * `refundSettledMinor` is required (row 4390): optional is what turns "I do not hold this figure"
   * into 0 and then into a remainder that overstates what is owed by the bank's part. The money did
   * reach the buyer - through the bank rather than through us - so it is money that went back, and
   * `refundSettledMinor` does not carry it because the marker deliberately stands still on this arm
   * (a chargeback is not this platform's refund; `chargebackLostMinor` is the loss record).
   *
   * `null` means no loss is recorded, which is the ordinary row, and it is not the same as a loss of
   * zero: both answer 0 here, and neither can be told from the other by a caller reading this.
   */
  chargebackLostMinor: number | null;
  /**
   * The money that actually went back, and REQUIRED (row 4390). It is the row's settled column and
   * nothing else: on the order row, `refundedMinor` is what the row has COMMITTED, reservations
   * included, so it is a different quantity rather than the same one spelled differently, and a
   * fallback to it would silently answer with the committed figure. A caller holding a fold state
   * maps it explicitly - `refundSettledMinor: state.refundedMinor` - and that one line is the visible
   * statement that on a fold state the settled figure is the fold's `refundedMinor`.
   *
   * Required rather than optional because optional is what turns "I do not hold this figure" into 0
   * and then into the whole total as outstanding - a silent answer that reads as a number. A fold
   * state has no such property, so handing one to this function is now a type error rather than a
   * wrong answer.
   *
   * `null` means nothing is recorded as settled, which is what the column means when it is null; it
   * is not "unknown". A caller that cannot say either way does not call this.
   */
  refundSettledMinor: number | null;
  moneyState?: string | null;
}): number => {
  if (order.moneyState === "refunded") return 0;
  const totalMinor = Math.round(Number(order.totalMinor ?? 0));
  const settledMinor = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
  // The bank's part came off the same payment, so it is subtracted here and nowhere else: the
  // marker cannot carry it (it stands still on a lost chargeback by rule) and the commitment cannot
  // either (it is what we promised, not what went back). Without this the row answers with a
  // remainder the buyer has already been given.
  const lostMinor = Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0)));
  return Math.max(0, totalMinor - settledMinor - lostMinor);
};

/**
 * Whether a figure is one a refund can move: a whole number of piastres above zero.
 *
 * Two readers, and they have to answer the same way, which is why this is one function. The send
 * asks it of the figure a caller handed it; the cancel door asks it of the total it is about to
 * price into that figure. The door asked only `> 0` while the send asked whole-and-positive, so a
 * total that overflows in piastres (1e308, whose hundredfold is Infinity) passed the door, reached
 * the send as an unpriceable figure, and came back as a refusal the door could not tell from a
 * provider answer - after the claim, so the cancellation stood with a refund a person had to price.
 *
 * The integer test is what catches that shape: Infinity is not an integer. `outstandingRefundMinor`
 * above rounds both of its inputs, so the figure the door hands the send is a whole number whenever
 * the total it prices is.
 */
export const isSendableRefundMinor = (amountMinor: number): boolean =>
  Number.isInteger(amountMinor) && amountMinor > 0;

// What the money block on the seller's order page is allowed to say (row 1222).
//
// The page used to print the database status as its payment verdict, so a
// refunded order read "Payment Status: Paid" - the row keeps `Paid` because
// there is no refunded status (order-status.ts says so at SALE_ORDER_STATUS) -
// and it printed `total`, the gross, under a label that claimed the seller had
// been paid it. A partial refund therefore showed "Paid" and "Total Paid:
// 500.00 EGP" with nothing anywhere saying 150.00 came back. The colour was the
// only thing that told the two apart, which a screen reader never hears and a
// reader who cannot tell green from amber never sees.
//
// So the words and the numbers are decided here, once, and the page renders
// them. Two rules hold this together:
//
//   The amount is not recomputed. "What did this order keep" is `netRevenueOf`,
//   the definition the seller's dashboard, the revenue chart and the payments
//   page already use (row 407: two definitions of one money question is how the
//   Payments page came to disagree with the Total Revenue card). The refunded
//   figure is the gross minus that, so the three numbers on the screen cannot
//   be read as one: they are one subtraction.
//
//   A state that has no number is said in words instead. A refund that was
//   requested and not sent is not money returned, a chargeback has taken
//   nothing yet, and a refund recorded with no amount cannot be priced at all -
//   printing a number for any of those would be the same defect in a new place.
//
// The words are the payments page's words ("Refunded", "Net after refund",
// "Refunds still to send", "At risk"), because a seller who reads 150.00 EGP owed on
// the payments page should not meet a different name for it on the order.
import { orderStatusLabel, refundOwedReading, revenueOf } from "@packages/utils/order-status";
import { orderTotalLabel } from "@packages/utils/order-total-label";
import { ORDER_HEADLINE_LABEL, refundUnattributedOf, type DerivedOrderState } from "@packages/utils/order-state";
import { CASE_REFUND_CLOSE_REASON, type CaseRefundCloseReason } from "@packages/utils/case-refund-close-reason";
import { formatEgp } from "@packages/utils/currency";

export type OrderPaymentTone = "paid" | "closed" | "attention";

export type OrderPaymentSummary = {
  /** The words in the Payment Status position. Never just the database status. */
  statusText: string;
  /**
   * What the colour is allowed to say, chosen rather than fallen out of a
   * predicate:
   *   paid      money arrived and none of it has gone back - green, and the only
   *             green in the block.
   *   closed    a refund completed, in full or in part. The state is over and the
   *             numbers say what happened, so it is neutral: amber here would put
   *             a finished refund in the same alarm colour as a refund that has
   *             not been sent.
   *   attention something is waiting on a person - a refund requested and not
   *             sent, a chargeback, a refund whose amount is not recorded - or
   *             the money never arrived.
   */
  tone: OrderPaymentTone;
  /**
   * What the total line is called. It answers "was this order ever paid?", not
   * "is it still paid?": a fully refunded order was paid, and calling its total
   * "Order total" there would tell an operator it never was.
   *
   * The label follows the order's status where nothing has happened to the
   * money, so a paid order reads "Total Paid:" even at 0.00 and an unpaid one
   * reads "Order total:"; every arm that reports a refund reads "Total Paid:"
   * because a refund is proof the order took money. A fully discounted order is
   * never marked Paid today, so it reads "Order total:"; one that did reach Paid
   * would read "Total Paid: 0.00", which is a copy question, not a labelling one.
   */
  totalLabel: "Total Paid:" | "Order total:";
  /** How much came back, in EGP. Present only when the row records an amount. */
  refunded?: number;
  /** What the order kept after the refund, in EGP. */
  net?: number;
  /** A refund requested and not sent yet, in EGP. Not money returned. */
  owed?: number;
  /**
   * What an open chargeback can still take, in EGP: what this order kept, not
   * its gross, so a part already refunded is not counted twice. Not money
   * returned either.
   */
  atRisk?: number;
  /** A sentence for the states where a number alone would mislead. */
  note?: string;
};

/**
 * The total label, once, for the whole block.
 *
 * Every arm below that reports a refund hardcodes "Total Paid:" and does not consult `paid`.
 * That is deliberate: a refund is proof the order did take money, so the question is already
 * answered by the arm's own facts. The last arm is the one with no such proof - nothing has
 * happened to the money and nothing says it arrived - so it is the only arm that has to ask,
 * and it asks `paid`, which the caller derives from the order's history rather than from the
 * status column. One rule, stated once, rather than five arms each repeating it.
 */
/**
 * What the money block reads, and where each field comes from.
 *
 * Two of these are the fold's answer (through `state`): the order's status, and whether the
 * money is with the shop. The rest are columns, and they are columns because no event writes
 * them - `refundStatus`, `refundSettledMinor`, `refundOwedMinor`, `refundUnattributedAt` and
 * `chargebackLostAt` have no arm in the fold, so a projection of the fold cannot carry them.
 * They stay on the row until the writers that move them record what they moved; the row
 * opened for those five facts is the change that would let this block stop mixing sources.
 *
 * Until then the block mixes, and this comment is the one place that says so rather than
 * leaving it to be discovered: status and `paid` are the log's, the figures are the row's.
 */
export type OrderPaymentRow = {
  status?: string | null;
  // The five the revenue fold reads are required, so a caller cannot pass a row whose select missed
  // one and have it priced as a zero. Each is still nullable: a row that genuinely holds null reads
  // as null.
  total: number | null;
  refundStatus: string | null;
  refundCaseCloseReason?: CaseRefundCloseReason | null;
  refundedMinor: number | null;
  refundSettledMinor: number | null;
  refundOwedMinor?: number | null;
  /**
   * The money already returned when the cap was recorded. `refundOwedReading` reads it
   * through `owedAgainstRecordedCapMinor`: without it a cap written after a partial settle
   * cannot tell that the cap is partly covered, and the answer becomes the whole cap. A
   * public type that omits a field the arithmetic depends on lets a caller pass a row that
   * answers differently from the one the tests built - the same defect #1582 fixed for
   * `refundSettledMinor`. Optional because the column is nullable and older rows carry null.
   */
  refundSettledBaseMinor?: number | null;
  refundUnattributedAt: Date | string | null;
  /**
   * When the bank decided a chargeback against this order, if it has. The status stays
   * "disputed" after the loss, so this is the only field on the row that separates an
   * open dispute from a lost one.
   */
  chargebackLostAt?: Date | string | null;
};

/**
 * What the card says about a refund whose amount is not recorded, in the row's own terms.
 *
 * One function because two arms print it: the settled-partial arm and the plain unpriced arm.
 * Two arms of one card must not disagree about one fact, and the fact is narrower than "a
 * refund is waiting": `failed` proves an attempt that did not go through, and every other
 * state in this arm proves only that no amount is recorded - the obligation may already have
 * been released, which the released-reservation writer does by flooring `refundedMinor` at
 * the marker and clearing cap, base and note while leaving the order status
 * (`case-decision.ts:705-714`). So they send the seller to the order instead of promising a
 * payment task.
 */
// What the card says when the case itself records a close without a payout. It states the
// recorded outcome and nothing more: not the amount the bank took, not that the whole payment
// came back, not which obligation a loss settled. A chargeback close accepts a loss up to the
// order total and a later, different loss can qualify an older case, so a sentence claiming the
// payment was returned would assert more than the case record says - and the record is all this
// line is allowed to speak for.
const sellerCaseChargebackNote =
  "This refund case was recorded as closed after a chargeback. No separate payout is recorded for this case.";

const unpricedRefundSentence = (status: string | null | undefined): string => {
  // The only ownership fact this row carries is the cap the queue writes when it queues a
  // refund, and this arm is the one with no cap - so nothing here separates a row the queue
  // still owns from one whose reservation was released. `pending` is not the separation
  // either: the release matches `reservationHoldingStatusClause`, which includes `pending`
  // (`case-release.ts:68-73,96-101`), and it clears cap, base and note without changing the
  // status (`case-decision.ts:705-714`). So every state in this arm gets the check, and
  // `failed` keeps the one fact it does prove - the attempt did not go through.
  const check =
    "Check the order before sending anything: the refund may already have gone back.";
  // Where the figure would come from, said without naming one. "This card does not name one"
  // was true and, on its own, misleading: it is the same sentence the seller reads on a row
  // where nothing is priced anywhere, and this row is not that row. The automated sweep and
  // the admin settle route both price a capless queued refund (`refundStillOwedMinor` in
  // `@packages/utils/order-status`, which the payouts page and the queue use too), so a
  // refund sent from here does get a figure - the card just cannot put a recorded amount on
  // a row whose own record has none.
  //
  // Two sources, because the arm covers two shapes: `manual` and `pending` are priced from
  // the order (its total, less what settled), and `manual_pending` is priced from the case
  // that owns it (that case's decision amount). Naming only the order would be false on
  // every case-owned row here, which is why the sentence says "or the case behind it" and
  // stops short of describing the subtraction: the two shapes subtract different markers,
  // and one clause cannot be right for both.
  const priced =
    "A refund sent from it is priced from the order or the case behind it.";
  if (status === "failed") {
    return `This refund could not be sent automatically, and this row records no amount for it, so this card does not name one. ${priced} ${check}`;
  }
  return `This row records no amount for this order's refund, so this card does not name one. ${priced} ${check}`;
};

/** EGP to the piastre, so a subtraction cannot leave 349.99999999 on the page. */
const toEgp = (value: number): number => Math.round(value * 100) / 100;

/**
 * @param paid the page's own predicate (status "Paid" and no refund status).
 *   Passed in rather than recomputed, so the word "paid" keeps the one
 *   definition it has on this page; this function decides what else to say.
 */
export const orderPaymentSummary = (
  order: OrderPaymentRow,
  paid: boolean,
  state?: DerivedOrderState | null,
): OrderPaymentSummary => {
  // The state the order is in, from the fold when the row has a history: the buyer's page
  // reads that same answer, and a seller told one state while the buyer is told another is
  // the worst version of two readers. A row with no log at all has nothing to fold, and the
  // column is the only thing that can answer for it - the same rule the order's own state
  // read applies (orderStateForScreen), for the same reason.
  const status = state
    ? ORDER_HEADLINE_LABEL[state.headline]
    : orderStatusLabel(order.status ?? undefined);
  const total = Number(order.total ?? 0);
  const refundStatus = String(order.refundStatus ?? "");
  const recordedRefund = order.refundedMinor ?? null;
  const caseClosedAfterChargeback =
    order.refundCaseCloseReason === CASE_REFUND_CLOSE_REASON.chargebackClosedWithoutPayout;

  // The money moved and this row cannot say how much: `netRevenueOf` refuses to
  // price it (it is not counted as revenue at all), so this page refuses too.
  // A number here would be a guess about someone's money.
  //
  // A row the provider reports as fully refunded is not this case even with no
  // amount on it: the status rule says the whole order went back, so that figure
  // is backed and the branch below prices it.
  // The mark has two homes and the column is only one of them. `state` is already this function's
  // third argument - it answers the headline a few lines up - so the fold that may add a mark the
  // column has not caught up with was in scope and unread here. `refundUnattributedOf` is the one
  // place the rule between the two homes is written; this arm asks it instead of the column.
  if (
    refundUnattributedOf({ refundUnattributedAt: order.refundUnattributedAt, state }) &&
    recordedRefund === null &&
    refundStatus !== "refunded"
  ) {
    // This arm has to stay first, because it is the one that refuses to price:
    // `netRevenueOf` answers 0 for a row like this, so a dispute decided ahead of
    // it would print "Refunded: 500.00" against money nobody attributed. It is
    // also reachable with a dispute on top - orders.ts:1987 stamps an order
    // unattributed when the provider's refund cannot be allocated, nothing clears
    // that stamp when a chargeback arrives, and the dispute writer's where clause
    // never looks at it - so the words carry both facts instead.
    const disputed = refundStatus === "disputed";
    // Row 1272, second arm: this branch returns before the disputed arm below, and it
    // carried the same false claim. Nothing clears `refundUnattributedAt` when a
    // chargeback arrives, and the lost-chargeback close does not clear it either, so a
    // row with an unallocatable refund that later loses a chargeback printed "the
    // buyer's bank is holding the payment" indefinitely, after the bank had taken it.
    // The amount is still not recorded here, which is this arm's own fact and stays.
    const lost = Boolean(order.chargebackLostAt);
    return {
      statusText: disputed
        ? lost
          ? `${status}, refund recorded, chargeback lost`
          : `${status}, refund recorded, payment disputed`
        : `${status}, refund recorded`,
      tone: "attention",
      totalLabel: "Total Paid:",
      note: disputed
        ? lost
          ? "A refund was recorded on this order without an amount, so how much came back is not recorded here, and the bank has since taken this payment on a chargeback."
          : "A refund was recorded on this order without an amount, so how much came back is not recorded here, and the buyer's bank is holding the payment as well."
        : "A refund was recorded on this order without an amount, so how much came back is not recorded here.",
    };
  }

  // From the fold this function already holds, as well as from the columns: `state` answers the
  // headline a few lines up, so a row the log says was refunded and whose columns never caught up
  // is priced here the same way the seller's dashboard prices it. A row with no state prices from
  // the columns, which is the same fallback `orderStateForScreen` makes for the word.
  const net = toEgp(revenueOf(order, state?.moneyState ?? null));
  const refunded = toEgp(total - net);

  // A refund larger than the sale is the one figure that must stay visible (netRevenueOf has no
  // clamp on purpose), and two numbers in two colours are only wrong if the seller does the
  // subtraction. So the card does the subtraction and prints the result.
  //
  // It prints the result and nothing else. The sentence used to end "That is not a rounding
  // difference", which is a claim about cause made by a function that only knows magnitude:
  // both figures are already rounded to the piastre by toEgp, the delta is the difference left
  // between them, and a one-piastre over-refund - provider rounding, an FX step on the
  // provider's side, a per-line split - is exactly the shape where the cause may well be
  // rounding. A card that says otherwise asserts as fact something nothing here measured.
  //
  // One sentence, used by both arms below, because a seller who sees two cards must not have to
  // work out whether they describe the same thing.
  const overRefundSentence = `${formatEgp(toEgp(refunded - total))} more has been refunded than this order was paid.`;

  // One classification for the whole card: priced carries a figure the system stands behind,
  // unpriced says a refund is outstanding with no amount recorded, none says there is nothing
  // owed. Read here rather than beside the arms that first needed it, because the loss arm below
  // asks it too: whether a figure is recorded decides whether a case's close can explain the row
  // at all.
  // The order's own log, already on this call as `state`: `committedMinor` there is what the log
  // says is committed rather than moved, and `refundOwedReading` reads it in the one arm that
  // has no cap column to price.
  const owedReading = refundOwedReading(order, state);
  const owed = owedReading.kind === "priced" ? toEgp(owedReading.owedMinor / 100) : 0;
  const anotherRefundWaiting = owed > 0;
  const owedUnpriced = owedReading.kind === "unpriced";
  const owedVerifying = owedReading.kind === "verifying";

  // A case's close explains a row that has no figure to price and no state of its own to speak
  // for it. It never speaks over a figure the system stands behind, over a provider answer still
  // being waited for, or over an open dispute: those are facts about the money, and a sentence
  // about a closed case would tell a seller there is nothing to pay on a row that says otherwise.
  // Two arms can reach this - the close can clear the order's refund status, and a row can keep
  // its status beside the bank's loss - so the shape is written once and both use it. The same
  // situation must not read as two different situations depending on which field is missing.
  const caseCloseExplainsRow =
    caseClosedAfterChargeback && owedReading.kind !== "priced" && (owedUnpriced || !refundStatus);

  const caseClosedAfterChargebackSummary = (): OrderPaymentSummary => ({
    statusText: `${status}, case closed after a chargeback`,
    // Closed, not attention: nothing is waiting on the seller here. Attention is for a row a
    // person has to act on, and this one has no figure to send and no task left.
    tone: "closed",
    totalLabel: "Total Paid:",
    ...(refunded > 0 ? { refunded, net } : {}),
    note: sellerCaseChargebackNote,
  });

  // A lost chargeback is a fact about the money, not about the refund status, so it is read
  // first and on its own. The close records the loss and clears `refundStatus` to null on both
  // paths that leave a refund state behind: the "disputed" stamp it takes off the row itself
  // (reconciliation.ts:845-854) and the queued refund it cancels when the provider shows nothing
  // live (:707-751, :817-827). An ordinary lost chargeback therefore arrives here with no refund
  // status at all - and a row that reaches the close with any other status keeps it, so a
  // "failed" or "manual_pending" row can carry the loss beside its status. Read from the status
  // first, that row fell through every arm below and printed a plain "Paid" over money that was
  // gone: row 1272's lost branch could not fire for the shape the close leaves.
  //
  // It sits after the unattributed arm above, which has to stay first because it refuses to
  // price the row at all, and whose own words already carry the loss.
  if (order.chargebackLostAt) {
    // The case's own record of the close outranks the generic loss sentence, on the same terms
    // as the arm below: a row that records a figure is priced, and an explanation that no payout
    // is recorded would contradict the figure on the same card.
    if (caseCloseExplainsRow) return caseClosedAfterChargebackSummary();
    return {
      statusText: `${status}, chargeback lost`,
      tone: "attention",
      totalLabel: "Total Paid:",
      ...(refunded > 0 ? { refunded } : {}),
      // No exposure figure: there is nothing left for the bank to take, and a number in the
      // attention colour would read as an exposure rather than its absence.
      note: "The bank has taken this payment back: the chargeback was lost, so there is nothing left for it to take.",
    };
  }

  // A chargeback is decided before the refund, because a row can carry both and
  // the settled-refund branch below would call it finished: a partial refund
  // settles and moves the marker without touching refundStatus
  // (order-refund-record.ts:145-175), and the dispute writer accepts a null
  // refundStatus because its guard only excludes the decided states
  // (orders.ts:1391-1405). So "part refunded, then charged back on the rest"
  // reaches this page, and it must not read as a completed refund.
  //
  // What the bank can still take is what the order kept - the net - not the
  // gross: the part already refunded is gone, and reporting the whole order here
  // would count it a second time.
  // This arm also swallows a positive refundOwedMinor: a row carrying both would
  // read "payment disputed" with the owed amount gone. That is not reachable
  // today - every writer that sets a positive refundOwedMinor sets refundStatus to
  // pending, manual or manual_pending in the same write (orders.ts:1714,
  // settle-pending-refund.ts:315, case-decision.ts:1613), and the dispute writer
  // refuses all three - but a writer that sets an amount without a status would
  // reopen it quietly, so it is written down here.
  if (refundStatus === "disputed") {
    // A dispute still in flight: no loss is recorded, or the arm above would have taken it.
    // The exposure is what the order kept, which is the one figure this card exists to show.
    const atRisk = toEgp(net);
    // "Refunded in full" is a claim about money that went back, so it needs an
    // order that took money. A zero-total order - a fully discounted one - has
    // net 0 with nothing refunded, and net <= 0 alone would describe it as
    // refunded in full.
    return {
      statusText:
        total > 0 && net <= 0
          ? `${status}, refunded in full, payment disputed`
          : refunded > 0
            ? `${status}, partly refunded, payment disputed`
            : `${status}, payment disputed`,
      tone: "attention",
      totalLabel: "Total Paid:",
      ...(refunded > 0 ? { refunded } : {}),
      // A figure only when there is something left to take. Zero in the attention
      // colour, on the one card that exists to show exposure, reads as an exposure
      // of zero rather than an absence of one; and a negative is not an amount a
      // bank can take at all. The sentence is true at both.
      ...(atRisk > 0 ? { atRisk } : {}),
      note: [
        atRisk > 0
          ? "The buyer's bank is holding this payment, so what this order kept can still be taken back."
          : "The buyer's bank is holding this payment, and there is nothing left of this order for it to take back.",
        ...(net < 0 ? [overRefundSentence] : []),
      ].join(" "),
    };
  }

  // Row 1271: this arm returns before the owed arm below, and it used to say only
  // "partly refunded", in the neutral colour, with no figure - so a row that took a
  // partial refund and then had another refund queued read as a finished refund
  // while a second one was waiting to be sent. The partial settles without touching
  // `refundStatus` (order-refund-record.ts:145-175) and the queue writes its cap
  // beside it, so both facts sit on one row.
  //
  // The owed figure is therefore read here, before this arm, and when it is
  // positive this arm reports it the way the owed arm below does: the same
  // `refundStillOwedMinor` reading, the same `owed` field, and so the page's own
  // "Refunds still to send:" line. Two arms of one card must not disagree about one
  // number. The colour follows the tone table at the top of this file - a refund
  // requested and not sent is "attention", and "closed" is for a refund that is
  // over.
  // Verification outranks price, so this arm sits above the priced and unpriced ones. An
  // `unverified` row means the provider could not be read, and nothing may be settled by hand
  // until it can (settle-pending-refund.ts:738-747): the money may already have gone back. A
  // cap written before the provider stopped answering survives the pending -> unverified
  // transition untouched (:759-776), so the cap is not a figure this card can stand behind
  // either - with a cap or without one, the row gets no amount and no "someone will send it".
  if (owedVerifying) {
    return {
      statusText: `${status}, refund not confirmed`,
      tone: "attention",
      totalLabel: "Total Paid:",
      ...(refunded > 0 ? { refunded } : {}),
      ...(refunded > 0 ? { net } : {}),
      note: "This order's refund could not be checked with the payment provider, so this card does not say whether it went back. Nothing is waiting to be sent by hand until that check answers.",
    };
  }

  // A close can clear the order's refund status, so the row arrives here with nothing on it that
  // says why no payout is due. Same predicate and same shape as the loss arm above.
  if (caseCloseExplainsRow) return caseClosedAfterChargebackSummary();

  if (refunded > 0) {
    if (owedUnpriced) {
      // A partial that settled and a second refund nobody priced: the arm below would say
      // the refund is over, and this one says what is missing instead.
      //
      // It says what the fields prove, which is less than "another refund outstanding".
      // Without a cap nothing on the row says a queue still owns the second refund: the
      // released-reservation writer produces exactly this shape beside a settled partial
      // (`case-decision.ts:705-714`), and it matches `pending` too (`case-release.ts:68-73,
      // 96-101`), so no status in this arm separates a queued refund from a released one.
      // The settled figure stays either way - it is money that went back - and the second
      // refund gets the same sentence the plain arm prints, so the caveat cannot be lost by
      // taking this early return.
      return {
        statusText: `${status}, partly refunded, another refund to check`,
        tone: "attention",
        totalLabel: "Total Paid:",
        refunded,
        net,
        note: unpricedRefundSentence(refundStatus),
      };
    }
    return {
      statusText:
        net <= 0
          ? anotherRefundWaiting
            ? "Refunded in full, another refund requested"
            : "Refunded in full"
          : anotherRefundWaiting
            ? `${status}, partly refunded, another refund requested`
            : `${status}, partly refunded`,
      tone: anotherRefundWaiting ? "attention" : "closed",
      totalLabel: "Total Paid:",
      refunded,
      net,
      ...(anotherRefundWaiting ? { owed } : {}),
      // No clamp, because `netRevenueOf` has none on purpose: a settled refund
      // larger than the order is the one figure that must stay visible. Same
      // sentence as the disputed arm: one fact, one explanation.
      note:
        [
          ...(net < 0 ? [overRefundSentence] : []),
          ...(anotherRefundWaiting
            ? [
                "A second refund on this order has not been sent yet, so it is not counted as money returned.",
              ]
            : []),
        ].join(" ") || undefined,
    };
  }

  // Committed and not sent. `netRevenueOf` keeps the whole order, which is right
  // - the money has not gone back - so the page says which wait this is.
  //
  // The figure is `refundStillOwedMinor`, the same one the payments page and the
  // admin settle route use: the cap the queue recorded, less the money that has
  // already gone back. The raw column alone is a cap frozen at queue time, so a
  // partial refund that settled after the row was queued left it saying the whole
  // amount - a number the seller would read as still to be sent.
  //
  // A row with no cap recorded keeps the words below rather than a figure: what to
  // send is priced when a person confirms at the provider, and this card has never
  // promised a number for a row that records none.
  if (owed > 0) {
    return {
      statusText: `${status}, refund requested`,
      tone: "attention",
      totalLabel: "Total Paid:",
      owed,
      note: "This refund has not been sent yet, so it is not counted as money returned.",
    };
  }

  // A refund decided and not sent, with no amount recorded on the row. The
  // cancellation path writes status Cancelled with refundStatus pending and no
  // refundOwedMinor (refund-obligations.ts:253), so without this the page read
  // "Cancelled" as though nothing had happened at all.
  if (owedUnpriced) {
    const queued = refundStatus === "pending";
    return {
      statusText: queued ? `${status}, refund pending` : `${status}, refund needs a person`,
      tone: "attention",
      totalLabel: "Total Paid:",
      // No figure here, and the note says why in the row's own terms: this row records no
      // amount for the refund, so the card cannot name one - and a zero would read as
      // settled, which is the mistake the admin queue avoids by answering null
      // (`refundOutstanding`, apps/admin-ui/src/utils/refund-queue.ts:201-220).
      //
      // The sentence says what the row actually knows. `failed` knows the attempt did not go
      // through, so "could not be sent automatically" is true - but it does not follow that
      // someone is waiting to send it, so even `failed` ends in the same check. Every other
      // state here knows only that no amount is recorded: the obligation may already have
      // been released, and `pending` is no exception because the release matches it too
      // (`case-release.ts:68-73,96-101`). `unverified` never reaches this arm - it
      // is `verifying`, above - because a provider that has not answered may already have
      // put the money back.
      note: unpricedRefundSentence(refundStatus),
    };
  }

  // The label reads the boolean, not the column it used to read. `paid` is the answer to
  // "was this order ever paid?" and it is passed in precisely so this function can label
  // with it; reading `order.status` here instead made the caller's boolean dead on the one
  // arm where nothing else had already decided - a row the fold says never took the money
  // was labelled "Total Paid:" over the column's word. Every arm above this one hardcodes
  // "Total Paid:" because a refund is proof the order did take money; this is the arm with
  // no such proof, so it is the arm that has to ask.
  return {
    statusText: status,
    tone: paid ? "paid" : "attention",
    // The one arm with no refund fact is the one that has to ask, and it asks the shared rule rather
    // than restating it: the admin order page reads the same function, and a rule stated twice is
    // how the two consoles came to disagree about the same order in the first place.
    totalLabel: orderTotalLabel(order, paid),
  };
};

// The one sentence the payment block may print, and the fact that selects it.
//
// The block used to print the column: `orderStatusLabel(order.status)` beside a
// `paid` flag read from `orders.status`. The money line under it now reads the log,
// so on a drifted row the two adjacent paragraphs contradicted each other. Every
// sentence here is selected by a folded fact, and there are four selectors and a
// silence - the silence is the answer for every other state, because the status
// headline and the refund line have already said what there is to say.
//
// What this module deliberately does not do: speak for `refund_pending`,
// `refund_manual`, `partly_refunded`, `disputed` or `refunded`. The refund line is
// the answer to "where is my money" in those states and it sits directly under the
// status; a second sentence about money beside it is two voices for one fact.
import type { MoneyOutcome } from "./money-outcome";
import { formatEgp, toMinorUnits } from "./currency";
import type { DerivedOrderState } from "./order-state";
import { settledReachesTotal } from "./refund-copy";

/**
 * The refund state the buyer's page has already resolved, as much of it as this block reads.
 *
 * Structural rather than imported: the resolver (`refundViewOf`) lives in the buyer app, and a
 * package that reached back into an app for a type would be the layering this repo keeps
 * one-way. The block needs only which of the answers it was given, so that is what it names.
 */
export type PaymentRefundView =
  | { kind: "settled" }
  | { kind: "partial"; amount: number }
  | { kind: "status"; status: string }
  | { kind: "silent" | "refused" | "failed" };

/**
 * The refund statuses whose own sentence says the money has come back. `manual_settled` is the
 * hand payout: the cash was handed over, and no statement will ever show it.
 */
const REFUND_STATUS_MONEY_BACK: readonly string[] = ["refunded", "manual_settled"];

/**
 * Whether the refund state and the settled figure together say the buyer's whole payment came
 * back.
 *
 * This is the half of the money question the log cannot answer. A refund settled on the row -
 * a provider refund, a hand payout, a figure a case recorded - never enters the order's event
 * log, so the fold still reads `paid` with nothing refunded while the sentence under the
 * figures says the money has been issued. The block read the fold alone and printed
 * "Total Paid 500.00 EGP" directly over that sentence.
 *
 * One predicate, called by the sentence and by the figures, because they used to judge the same
 * input separately: the sentence layer silenced the paid line on the refund status alone while
 * the figure layer arbitrated with the settled amount, so a row whose status still said the
 * whole refund settled over a part could lose its sentence and keep its "Total Paid" - the
 * two-voices shape this file exists to remove, one layer apart.
 *
 * The arithmetic is `settledReachesTotal`, the one copy, in refund-copy.ts, and the buyer's
 * refund resolver imports it too. The two callers still differ either side of it: the block
 * passes the larger of the fold's figure and the row's, and answers "whole" when no figure was
 * sent, where the resolver reads the row's figure alone and answers "not whole". So they agree
 * wherever a figure and a total are both present, which is the case this block is about, and
 * they differ deliberately where one is missing.
 *
 * A part that came back is not this: the buyer did pay the rest, the block's total is true of
 * it, and the partial sentence under the figures already carries the arithmetic.
 */
const refundCameBackInFull = (
  view: PaymentRefundView | null | undefined,
  settledMinor: number | null | undefined,
  totalMajor: number | string | null | undefined
): boolean => {
  if (!view) return false;
  const saysWhole =
    view.kind === "settled" ||
    (view.kind === "status" && REFUND_STATUS_MONEY_BACK.includes(String(view.status)));
  if (!saysWhole) return false;
  // No figure, or no total to be a whole of: the status is the only evidence, so it decides.
  const figure = Math.max(0, Math.round(Number(settledMinor ?? 0)));
  if (toMinorUnits(totalMajor) === null || figure <= 0) return true;
  return settledReachesTotal(figure, totalMajor);
};

export const PAYMENT_LINE = {
  /** No payment event at all, and the order is still waiting for one. */
  nothingCharged: "Nothing has been charged yet.",
  /** A cash order: nothing has been paid, and the money is collected on delivery. */
  cashOnDelivery: "You pay when it arrives.",
  /** The money is in, and the order is still on its way through the shop. */
  paidInProgress: "The shop has your payment and is getting the order ready.",
  /** The order closed without a payment, so the buyer owes nothing and gets nothing. */
  closedUnpaid: "This order closed without payment. Nothing was charged.",
} as const;

/**
 * The steps at which "the shop has your payment and is getting the order ready" is
 * true: placed and packed, and nothing after that.
 *
 * Shipped and out for delivery were in this set and are not any more. The status
 * sentence for those steps is "It has left the shop", and printing "is getting the
 * order ready" under it reads as a shop preparing a parcel it has already sent. The
 * block speaks when it has something the headline does not; once the parcel has gone,
 * the headline and Total Paid carry it.
 */
const IN_PROGRESS_HEADLINES = ["placed", "packed"];

/**
 * The payment sentence for a folded state, or null when the block says nothing.
 *
 * Null is the common answer, and it is not a fallback: a state the block does not
 * speak for is a state where another line on the page is already the answer.
 */
export const paymentLineOf = (
  state: Pick<DerivedOrderState, "moneyState" | "headline" | "paymentTerms"> | null | undefined,
  opts: {
    /**
     * Where the buyer's money is, from moneyOutcomeOf. The block states a money fact, so it
     * takes the card's one answer like the stage line and the figures do.
     */
    moneyOutcome?: MoneyOutcome;
    /**
     * The refund state the page resolved. Every sentence below says the shop has the payment,
     * which is the opposite of a row whose money has come back, so on that row the block says
     * nothing and leaves the refund line under it as the answer.
     */
    refundView?: PaymentRefundView | null;
    /**
     * The row's settled figure and the order's total, so this layer arbitrates a whole refund
     * with the same predicate the figures use. The fold's own figure is not read here: a fold
     * that carries a money fact has already answered above this point.
     */
    settledMinor?: number | null;
    totalMajor?: number | string | null;
  } = {}
): string | null => {
  if (!state) return null;

  // The bank has the money. Every sentence this block can print on a paid order says the
  // shop has it, which is the opposite of what happened: the row is placed and paid in the
  // log, and the log is right about the order and wrong about the money. The block says
  // nothing here, which is its own rule for a state another line already answers - the
  // refund sentence on the card says where the payment went.
  if (opts.moneyOutcome?.kind === "taken_back_by_bank") return null;

  // The refund state says the money came back. This is the shape the log cannot see: a refund
  // settled on the row leaves the fold reading `paid`, so the paid sentence was printed
  // directly above "The refund has been issued to your payment method" - one screen, two
  // answers about the same money, and the false one read like a receipt.
  if (refundCameBackInFull(opts.refundView, opts.settledMinor, opts.totalMajor)) return null;

  // Checked first, because `closed_unpaid` can carry a paid money state: the fold
  // sets the status to abandoned on a payment that abandoned *after* it settled, and
  // "nothing was charged" over that order would be false.
  if (state.headline === "closed_unpaid") {
    return state.moneyState === "paid" ? null : PAYMENT_LINE.closedUnpaid;
  }

  if (state.moneyState === "unpaid") {
    // A cancelled order is not waiting for a payment, and the cash sentence is a demand:
    // "you pay when it arrives" under a cancelled order tells the buyer to pay for
    // something that is not coming. The headline and the refund line answer this state;
    // the block says nothing. Found on the live stack, on a cancelled cash-on-delivery
    // order that had never had a payment to collect.
    if (state.headline === "cancelled") return null;
    // Cash next: a cash order is `unpaid` for its whole life, so the awaiting-payment
    // sentence would be true of it and useless - the buyer's question is when they pay,
    // not whether they have.
    if (state.paymentTerms === "cod") return PAYMENT_LINE.cashOnDelivery;
    if (state.headline === "awaiting_payment") return PAYMENT_LINE.nothingCharged;
    return null;
  }

  if (
    state.moneyState === "paid" &&
    IN_PROGRESS_HEADLINES.includes(state.headline)
  ) {
    return PAYMENT_LINE.paidInProgress;
  }

  return null;
};

/**
 * The figures the block prints under its sentence, and where each one comes from.
 *
 * The block used to print one figure, `orders.total`, under a label chosen by the
 * column's `status === "Paid"`. On a partly refunded order that printed
 * "Total Paid 5,000.00 EGP" directly under "150.00 EGP of 5,000.00 EGP has been
 * refunded": two statements about the same money, from two sources, and the buyer
 * left to subtract one from the other. A page that answers "what happened to my
 * money" prints the arithmetic, not the two halves of it.
 *
 * So with a log the block prints what the order cost, what came back, and what is
 * left, all three from the fold: `refundedMinor` is the settled total the log added
 * up, and the order's total goes through the one conversion in `currency.ts` so the
 * figures are in the same units. A label is never chosen from a column while the
 * figure beside it comes from the log.
 */
export type PaymentFigure = { label: string; value: string };

/**
 * The labels the block may put on a figure, one per fact.
 *
 * The two halves of a refund are different facts and used to share one shape: a row
 * that owed the buyer money printed the total and nothing else, while a partly
 * refunded row printed the arithmetic. So the buyer most worried about their money was
 * the one given no number at all, told the amount was "still owed" and left to guess
 * it was the total they paid.
 *
 * Every label below says exactly one thing, and no figure is ever printed under a label
 * that overstates it:
 * - `Remaining` is the part of the order that stays with the shop on a partial refund.
 *   Nobody owes it, which is why the owed states do not use it.
 * - `Not yet back` is the order's money the row has not recorded as returned. It is the
 *   arithmetic the page can defend on every row.
 * - `Not confirmed back` is the same figure where the provider could not be read: what
 *   the row cannot confirm is whether the money landed, not how much of the order is
 *   outstanding.
 */
export const PAYMENT_FIGURE_LABEL = {
  totalPaid: "Total Paid",
  orderTotal: "Order total",
  refunded: "Refunded",
  remaining: "Remaining",
  notYetBack: "Not yet back",
  notConfirmedBack: "Not confirmed back",
  // The bank clawed the payment back. "Not confirmed back" said the opposite of the
  // sentence above it on a loss row, so the figure names the party that has the money.
  takenBackByBank: "Taken back by your bank",
} as const;

/**
 * The label for the outstanding figure on a folded money state, or null when that state
 * has nothing outstanding to name.
 *
 * Keyed on the money state rather than on a category, so a state added later gets no
 * figure until someone decides what its money means - the same reason the failure
 * allow-list in order-state.ts is a list of named states.
 */
const OUTSTANDING_LABEL_BY_MONEY_STATE: Partial<Record<string, string>> = {
  partly_refunded: PAYMENT_FIGURE_LABEL.remaining,
  refund_pending: PAYMENT_FIGURE_LABEL.notYetBack,
  refund_manual: PAYMENT_FIGURE_LABEL.notYetBack,
  refund_unverified: PAYMENT_FIGURE_LABEL.notConfirmedBack,
};

/**
 * The same answer for an order with no log, where the row's own status is the truth.
 *
 * `failed` is here because a refund the provider refused leaves the money with the shop
 * and the buyer still owed it; the state's own sentence says the attempt failed, and the
 * figure says how much is not back.
 */
const OUTSTANDING_LABEL_BY_REFUND_STATUS: Partial<Record<string, string>> = {
  pending: PAYMENT_FIGURE_LABEL.notYetBack,
  manual: PAYMENT_FIGURE_LABEL.notYetBack,
  manual_pending: PAYMENT_FIGURE_LABEL.notYetBack,
  failed: PAYMENT_FIGURE_LABEL.notYetBack,
  unverified: PAYMENT_FIGURE_LABEL.notConfirmedBack,
};

/**
 * What the block prints, in the same shape in every state: the total, what came back
 * when any of it did, and - when a refund is owed or unconfirmed - how much of the
 * order's money is not back.
 *
 * The outstanding figure is `total - settled` and not the decision's own amount, and
 * that is deliberate: the buyer's payload carries no committed or reserved figure
 * (ORDER_BUYER_REFUND_VIEW in the order service sends the settled amount and says why),
 * so a case that decided a partial refund would print the decision's number here as if
 * it were the whole order's. `total - settled` is the one figure the page can compute
 * from what it is given, and the label says what it is rather than what a reader might
 * wish it were.
 */
export const paymentFiguresOf = ({
  state,
  totalMajor,
  moneyArrived,
  settledMinor,
  refundStatus,
  cashOnDelivery,
  moneyOutcome,
  chargebackLostMinor,
  refundView,
}: {
  state: Pick<DerivedOrderState, "moneyState" | "refundedMinor"> | null | undefined;
  /**
   * Where the buyer's money is, from moneyOutcomeOf. When the bank took it back, the
   * outstanding figure is what the bank has, not what the platform has not confirmed.
   */
  moneyOutcome?: MoneyOutcome;
  /**
   * The refund state the page resolved, from the same resolver that chose the sentence under
   * these figures. The fold cannot see a refund recorded on the row, and the figures printed
   * "Total Paid" over one while the sentence beside it said the money had come back.
   */
  refundView?: PaymentRefundView | null;
  /**
   * What the bank actually took, when the payload carries it. The buyer's payload does
   * not: it sends the sweep's stop token instead, because the bank's figure is not a
   * buyer's business (money-outcome.ts:52-56). A reader that has the loss columns passes
   * them here, and only then can the figure name the bank.
   */
  chargebackLostMinor?: number | null;
  totalMajor: number | string | null | undefined;
  /** Whether any money arrived at all, read from the fold when the order has a log. */
  moneyArrived: boolean;
  /** The row's settled figure, read only when the order has no log. */
  settledMinor?: number | null;
  /** The row's own refund status, read only when the order has no log. */
  refundStatus?: string | null;
  /**
   * Nothing went through the platform, so nothing is owed back through it. The same
   * guard `refundStatusOf` applies to the sentence, applied to the figures.
   */
  cashOnDelivery?: boolean;
}): PaymentFigure[] => {
  const totalMinor = toMinorUnits(totalMajor);
  // The log's figure wins when the order has one, the row's only when it has none: the
  // column is a projection other writers also set, and a page that picks for itself is
  // how one row came to print two stories about one payment.
  const settled = Math.max(
    0,
    Math.round(Number(state ? (state.refundedMinor ?? 0) : (settledMinor ?? 0))),
  );

  const figures: PaymentFigure[] = [
    {
      label: moneyArrived ? PAYMENT_FIGURE_LABEL.totalPaid : PAYMENT_FIGURE_LABEL.orderTotal,
      value: formatEgp(totalMajor),
    },
  ];

  // What the refund state says came back in full, and the row's own settled figure for it.
  // `refundSettledMinor` is money that actually moved, not a decision's commitment, so it is
  // the same figure the refund sentence above these lines is quoting; the fold has nothing at
  // all for a refund recorded on the row.
  const backInFull = refundCameBackInFull(refundView, null, null);
  const rowSettled = Math.max(0, Math.round(Number(settledMinor ?? 0)));
  // The log's figure still wins where the fold has one: `settled` is non-zero only when the
  // fold recorded a refund, and the two cannot disagree about a refund both of them saw.
  const settledBack = Math.max(settled, backInFull ? rowSettled : 0);

  // The same predicate the sentence layer calls: the figure arbitrates where there is one, so
  // a status still saying the whole refund settled over a part cannot take the buyer's "Total
  // Paid" away from an order they paid the rest of.
  const cameBackInFull = refundCameBackInFull(refundView, settledBack, totalMajor);

  // The cost stops being "Total Paid" the moment the money came back, from the log or from the
  // row. What came back, when a figure says it did: no figure is invented for a row whose
  // settled amount nobody sent, and the sentence under the figures already says it.
  const relabel = Boolean(state && settled > 0) || cameBackInFull;
  if (relabel) {
    figures[0] = { label: PAYMENT_FIGURE_LABEL.orderTotal, value: formatEgp(totalMajor) };
    if (settledBack > 0) {
      figures.push({ label: PAYMENT_FIGURE_LABEL.refunded, value: formatEgp(settledBack / 100) });
    }
  }

  // The outcome outranks the state's own label: on a loss row the money-state map has
  // nothing to say (the row keeps whatever status it had), and the refund-status map says
  // "Not confirmed back", which is the opposite of what the sentence above it says.
  const outstandingLabel =
    moneyOutcome?.kind === "taken_back_by_bank"
      ? PAYMENT_FIGURE_LABEL.takenBackByBank
      : cashOnDelivery
        ? null
        : state
          ? OUTSTANDING_LABEL_BY_MONEY_STATE[String(state.moneyState)]
          : OUTSTANDING_LABEL_BY_REFUND_STATUS[String(refundStatus ?? "")];

  // The bank's clawback is the one figure this screen cannot compute. `total - settled` is
  // what is left of the order, not what the bank took: a chargeback can be for part of the
  // order, and on a partly settled loss the remainder is larger than the loss. Printing it
  // under "Taken back by your bank" named an amount the bank never took. So the figure is
  // the bank's own when the payload carries it, and absent when it does not - the sentence
  // above the figures already says the bank has the payment.
  // A money state that says part of the payment came back, with no figure recording how much.
  // The fold adds `amountMinor ?? 0`, so a refund recorded without an amount leaves the settled
  // figure at 0 while the state says money moved - and `total - 0` then prints the whole order
  // under "Remaining", two lines under a sentence saying part of it has been refunded. The
  // remainder is unknown there, so it is not printed: a figure that contradicts the sentence
  // above it is worse than no figure, and a money column that sometimes holds a word reads as a
  // bug to the buyer and as a missing value to whoever styles it next.
  const refundAmountUnknown =
    Boolean(state) &&
    (state?.moneyState === "partly_refunded" || state?.moneyState === "refunded") &&
    settledBack === 0;
  const outstandingMinor =
    moneyOutcome?.kind === "taken_back_by_bank"
      ? typeof chargebackLostMinor === "number" && chargebackLostMinor > 0
        ? Math.round(chargebackLostMinor)
        : null
      : refundAmountUnknown || totalMinor === null
        ? null
        : totalMinor - settledBack;
  if (outstandingLabel && outstandingMinor !== null && outstandingMinor > 0) {
    figures.push({ label: outstandingLabel, value: formatEgp(outstandingMinor / 100) });
  }

  return figures;
};

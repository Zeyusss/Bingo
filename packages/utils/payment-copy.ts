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
import { CASE_STATUSES } from "./case-status";
import { CHANNELS, channelOf, isCashOnDelivery } from "./payment-method";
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
  // A cash order's sentence is not here: it carries the figure the buyer has to hand over and
  // it changes once the parcel has arrived, so it comes from cashOwedLineFor below. A constant
  // could only say one of those two things.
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
  state: Parameters<typeof paymentLineEntryOf>[0],
  opts: Parameters<typeof paymentLineEntryOf>[1],
): string | null => paymentLineEntryOf(state, opts)?.sentence ?? null;

/**
 * The identity of the sentence the block would print, or null when it prints nothing. The page
 * compares this with the headline's own code instead of comparing the two sentences' text.
 */
export const paymentLineKeyOf = (
  state: Parameters<typeof paymentLineEntryOf>[0],
  opts: Parameters<typeof paymentLineEntryOf>[1],
): string | null => paymentLineEntryOf(state, opts)?.key ?? null;

/**
 * How the buyer paid, in the words the money block prints on both of its branches.
 *
 * One owner because the block draws this line from two branches - the state branch, which has the
 * order's log and prints the money sentence, and the no-state branch, which prints the status pair.
 * They had drifted: the method line existed only in the second, so on every order the page serves
 * with a log the buyer was never told how they paid, and a refunded order - where the money sentence
 * is silent because there is nothing left for it to say - is simply where the absence became the
 * only thing on the line (row B). The row was filed as a suppression defect because that is the
 * state it was seen in; the suppression was never the cause.
 *
 * Cash keeps its own word. "Cash on Delivery" is what the buyer met at checkout, and a row whose
 * method reads `cash` must not print the raw token beside it. What the buyer still has to hand over
 * is a different fact and lives on the cash line, not here.
 */
export const PAYMENT_METHOD_LABEL = "Payment method";

export const paymentMethodWordOf = (paymentMethod: string | null | undefined): string | null => {
  if (!paymentMethod) return null;
  // Through the channel, not the raw label. The writers store `card` and `cod` now, and every row
  // written before that carries the legacy literal - so this is the one place a stored value becomes
  // a sentence, for both, and a page that printed the column would show "cod" where the buyer met
  // "Cash on Delivery".
  const channel = channelOf({ paymentMethod });
  if (channel === CHANNELS.COD) return "Cash on Delivery";
  if (channel === CHANNELS.CARD) return "Credit Card";
  if (channel === CHANNELS.PAYMOB) return "Paymob";
  // A label no channel claims is still printed: it is a fact about the row, and hiding it would
  // leave the buyer with no method line at all on an order that recorded one.
  return isCashOnDelivery(paymentMethod) ? "Cash on Delivery" : paymentMethod;
};

/**
 * The sentence and its identity, from one place: the two cannot disagree because the branch that
 * chooses the words chooses the code beside them. A caller that has its own sentence compares
 * codes rather than copy, so a wording change does not silently stop the comparison.
 */
const paymentLineEntryOf = (
  // `delivery` is required, and that is the point of it: the cash sentence is a claim about
  // the parcel, so a caller that cannot see the parcel has to say `unknown` instead of leaving
  // a field out and silently getting the "when it arrives" arm.
  state:
    | (Pick<DerivedOrderState, "moneyState" | "headline" | "paymentTerms"> & {
        delivery: "arrived" | "not_arrived" | "unknown";
      })
    | null
    | undefined,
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
): { key: string; sentence: string } | null => {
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
    return state.moneyState === "paid" ? null : { key: "closed_unpaid", sentence: PAYMENT_LINE.closedUnpaid };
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
    if (state.paymentTerms === "cod") {
      // The sentence carries the figure, and it changes once the parcel has arrived: "when it
      // arrives" is false on a delivered order whose cash was never collected, which is what
      // this arm printed there. An order the payload cannot price gets no sentence rather than
      // a sentence with no number in it.
      const sentence = cashOwedLineFor({
        totalMajor: opts.totalMajor,
        refundSettledMinor: opts.settledMinor,
        delivery: state.delivery,
      });
      // The one code a headline can also carry, which is what the page compares.
      return sentence ? { key: "cash_instruction", sentence } : null;
    }
    if (state.headline === "awaiting_payment") return { key: "nothing_charged", sentence: PAYMENT_LINE.nothingCharged };
    return null;
  }

  if (
    state.moneyState === "paid" &&
    IN_PROGRESS_HEADLINES.includes(state.headline)
  ) {
    return { key: "paid_in_progress", sentence: PAYMENT_LINE.paidInProgress };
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
/**
 * The case states this build reads as a live case: the case model's own list, less the one status
 * it lists as filed away.
 *
 * Derived rather than retyped, so a status added to the model has to be decided here instead of
 * joining the money word by default - a spec pins the three this build means. What the list is for
 * is narrower than "a case exists": it decides whether a figure may say who is holding the money,
 * which is why a state the build cannot read is not on it.
 */
export const CASE_STATES_WITH_SHOP: readonly string[] = CASE_STATUSES.filter(
  (status) => status !== "closed"
);

export const PAYMENT_FIGURE_LABEL = {
  totalPaid: "Total Paid",
  orderTotal: "Order total",
  refunded: "Refunded",
  // The same figure while the money is owed rather than returned. "Refunded 80.00 EGP" four lines
  // under a sentence saying the money is still owed is the contradiction #1876 removed from the
  // sentence, surviving in the label - and the label is what a buyer skims first.
  refundOwed: "Refund owed",
  remaining: "Remaining",
  // The same figure where a case this build reads as live is open on the order. The money has not
  // come back and the shop is the party holding it, so the word says where it is rather than
  // naming a remainder the buyer might read as an amount still being argued about. "Remaining"
  // stays on a part-refunded row with no case open, where the arithmetic remainder is exactly
  // what it says, and on a row whose case state this build cannot read.
  remainingWithShop: "Still with the shop",
  notYetBack: "Not yet back",
  notConfirmedBack: "Not confirmed back",
  // The bank clawed the payment back. "Not confirmed back" said the opposite of the
  // sentence above it on a loss row, so the figure names the party that has the money.
  takenBackByBank: "Taken back by your bank",
} as const;



/**
 * What a cash-on-delivery buyer still has to hand over.
 *
 * Two arms of the money block talk about cash, and before this they did not say the same
 * thing: the arm with a folded state printed "You pay when it arrives." with no figure, and
 * the arm with no folded state printed nothing at all. The sentence a buyer needs is the same
 * in both - how much, and when - so it is one selector, and each arm answers only the
 * question it can: whether cash is still owed.
 *
 * The figure is the order's own, never a literal, and a total the payload cannot price, or a
 * zero total, is no sentence rather than a sentence with no number in it.
 *
 * The two answers are not one sentence: before the parcel arrives the buyer will pay the
 * courier, which is a reassurance; after it has arrived, "you will pay when it arrives" is
 * false, and what is true is that no collection is recorded - a fact about the record, not an
 * accusation about the buyer.
 */
export const cashOwedLineFor = ({
  totalMajor,
  refundSettledMinor,
  delivery,
}: {
  totalMajor?: number | string | null;
  /**
   * The money that has actually gone back to the buyer, in minor units - the column the order
   * row carries, not the fold's reservation. A reservation is money the buyer still owes and
   * gets back separately, so it does not reduce what the courier collects; a settled refund
   * does, because it left against this order's price.
   */
  refundSettledMinor?: number | null;
  /**
   * Where the parcel is, from the column the page's other gates read. Three values, and the
   * third is not an omission: a caller that cannot see the parcel has to say `unknown` rather
   * than leave the field out, because the default for a missing value would be a sentence that
   * claims something about a parcel the caller cannot see.
   */
  delivery: "arrived" | "not_arrived" | "unknown";
}): string | null => {
  // The subtraction happens in minor units and converts once. `totalMajor` is major and
  // `refundSettledMinor` is minor: subtracting across the two is the hundred-fold class where
  // every intermediate magnitude stays plausible, so nothing downstream refuses it.
  //
  // Why subtracting this column is right here, and what would break it. The column is not a price
  // reduction by construction: `recordRefundedMinor`'s money-moved arm deliberately records money
  // past the order total, and `settledMarkerFor` does not clamp, so the figure can exceed the
  // price. On a cash-on-delivery order it is a price reduction anyway, because a cash order has no
  // provider payment - every provider-side writer is unreachable on it - and the only writer left
  // is the case-decision hand payout, which is bounded by the order's own lines. So the invariant
  // this subtraction relies on is the order's shape, not the column's. If a non-refund writer ever
  // reaches a cash order, or a provider payment ever exists on one, this needs the payout's kind
  // and becomes a subtraction over a filtered subset. The floor below is what keeps the over-total
  // shapes that cannot reach a cash order from printing a negative if they ever do.
  // Whether the payload can price the order is asked of the raw value, before the conversion.
  // `Number(null)` is 0 and finite, so coercing first turned an unpriceable total into a
  // zero-priced order and the arm below could never fire: every null total was answered as "owes
  // nothing" by the zero-total branch further down, which is the same answer for two different
  // facts.
  const priceable = totalMajor != null && Number.isFinite(Number(totalMajor));
  const totalMinor = priceable ? toMinorUnits(Number(totalMajor)) : null;
  const settledMinor = Number.isFinite(Number(refundSettledMinor)) ? Math.max(0, Number(refundSettledMinor)) : 0;
  if (totalMinor === null || !Number.isFinite(totalMinor)) {
    // The order cannot be priced, but money has already gone back against it. This used to answer
    // null, and on a cash row null is not silence: the page suppresses the fold's "You pay when it
    // arrives." only when this selector returns a sentence, so a buyer on a partly settled cash
    // order with an unpriceable total was told to hand over cash for an order that had already
    // returned some of it. No figure, because there is no priceable one to name; the fact that
    // does not depend on the price is that some of this order came back.
    if (settledMinor > 0) return "Some of this order has already come back to you in cash.";
    return null;
  }
  // Floored at zero: a settled figure above the total leaves nothing to collect, and a negative
  // sentence would ask the buyer for money the shop owes them.
  const owedMinor = Math.max(0, totalMinor - settledMinor);
  // Nothing left to collect. This used to be no sentence at all, and silence here is not
  // neutral: the fold reads a cash order as unpaid for its whole life, so the headline prints
  // "You pay when it arrives.", and on a cash row the refund line is silent - which left the
  // instruction to hand over money that had already come back as the only sentence on screen.
  // A sentence naming what came back is not a sentence naming zero, so it says the full price
  // came back and that nothing is left to pay. It is not gated on the parcel, because it is
  // true before and after arrival, and it carries the same code as the headline's cash
  // instruction so the page suppresses that instruction from the comparison it already makes.
  if (owedMinor <= 0) {
    // A zero total owes nothing and has no figure to name; a payload that cannot price the
    // order never reaches here. The floor below keeps a zero-priced order from printing a
    // sentence about 0.00 EGP.
    if (totalMinor <= 0) return null;
    return `Nothing left to pay: the full ${formatEgp(totalMinor / 100)} came back to you in cash.`;
  }
  const figure = formatEgp(owedMinor / 100);
  if (delivery === "arrived") {
    // The net, not the gross: the refund line under this block already names what came back, and
    // naming the gross here would leave the buyer to do the subtraction the block exists to do.
    // And the sentence says whose side of the transaction the figure is on. On a partly settled
    // cash order the refund line beside it names the SAME figure coming back to the buyer - the
    // total less what has settled, twice - so a bare "the 4,000.00 EGP cash payment has not been
    // recorded as collected" read as one fact stated twice, in opposite directions.
    return `You still owe the courier ${figure} in cash: the payment has not been recorded as collected.`;
  }
  if (delivery === "unknown") {
    // Names the figure and the term, and says nothing about the parcel: this is the arm a caller
    // lands in when it cannot see the delivery, and it must not make the strongest claim on the
    // screen while claiming to know the least.
    return `You'll pay ${figure} in cash on delivery.`;
  }
  return `You'll pay the courier ${figure} when it arrives.`;
};
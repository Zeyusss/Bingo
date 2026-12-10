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
import { formatEgp, toMinorUnits } from "./currency";
import type { DerivedOrderState } from "./order-state";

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
  state: Pick<DerivedOrderState, "moneyState" | "headline" | "paymentTerms"> | null | undefined
): string | null => {
  if (!state) return null;

  // Checked first, because `closed_unpaid` can carry a paid money state: the fold
  // sets the status to abandoned on a payment that abandoned *after* it settled, and
  // "nothing was charged" over that order would be false.
  if (state.headline === "closed_unpaid") {
    return state.moneyState === "paid" ? null : PAYMENT_LINE.closedUnpaid;
  }

  if (state.moneyState === "unpaid") {
    // Cash first: a cash order is `unpaid` for its whole life, so the awaiting-payment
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

export const paymentFiguresOf = ({
  state,
  totalMajor,
  moneyArrived,
}: {
  state: Pick<DerivedOrderState, "moneyState" | "refundedMinor"> | null | undefined;
  totalMajor: number | string | null | undefined;
  /** Whether any money arrived at all, read from the fold when the order has a log. */
  moneyArrived: boolean;
}): PaymentFigure[] => {
  const totalMinor = toMinorUnits(totalMajor);
  const refundedMinor = Math.max(0, Math.round(Number(state?.refundedMinor ?? 0)));

  // Nothing has come back: one figure, labelled as it was.
  if (!state || refundedMinor <= 0) {
    return [
      { label: moneyArrived ? "Total Paid" : "Order total", value: formatEgp(totalMajor) },
    ];
  }

  const figures: PaymentFigure[] = [
    { label: "Order total", value: formatEgp(totalMajor) },
    { label: "Refunded", value: formatEgp(refundedMinor / 100) },
  ];

  // The remainder only exists when the total does. A total we do not have is a figure
  // we do not print, never a zero: "Remaining 0.00 EGP" over an unknown total is a
  // promise the page cannot keep. A full refund leaves nothing over, so it prints the
  // two figures and stops - the sentence above already says the money came back.
  const remainingMinor = totalMinor === null ? null : totalMinor - refundedMinor;
  if (remainingMinor !== null && remainingMinor > 0) {
    figures.push({ label: "Remaining", value: formatEgp(remainingMinor / 100) });
  }

  return figures;
};

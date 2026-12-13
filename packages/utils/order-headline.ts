import { formatEgp, toMinorUnits } from "./currency";
import { moneyOutcomeOf } from "./money-outcome";
import { orderStatusView, STATE_MAY_BE_BEHIND_LINE, type DerivedOrderState, type OrderStatusContext } from "./order-state";
import { isCashOnDelivery } from "./payment-method";
import { CHARGEBACK_LOST_LINE, partialRefundSentence, refundLabelFor, refundLineFor, settledReachesTotal } from "./refund-copy";
import { partialRefundLabel, refundLabel, refundViewOf } from "./refund-status";

/** Public display copy only. Never a transition, eligibility decision or money input. */
export type OrderHeadlineView = Readonly<{
  label: string;
  sentence: string;
  /** This sentence is addressed to the buyer, not the person reading the seller's list. */
  buyerUpdate: boolean;
  refundDetail?: Readonly<{ sentence: string; buyerUpdate: boolean }>;
}>;

export const ORDER_HEADLINE_UNAVAILABLE: OrderHeadlineView = {
  label: "We cannot show this order's status.",
  sentence: "This order was placed before we started keeping its history, so we cannot show its progress on this page.",
  buyerUpdate: false,
};

type RefundFacts = Parameters<typeof refundViewOf>[0];

/** Use the existing buyer readings and words. The new precedence table is not applied here. */
export function orderHeadlineForScreen(
  state: DerivedOrderState | null,
  facts: RefundFacts,
  cancellation: Pick<OrderStatusContext, "cancelledBy" | "cancelledCause" | "cancelledRefunded"> = {},
): OrderHeadlineView {
  const cashOnDelivery = isCashOnDelivery(facts.paymentMethod);
  const moneyOutcome = moneyOutcomeOf({
    cashOnDelivery,
    moneyState: state?.moneyState,
    refundStatus: facts.refundStatus,
    refundSweepStopped: facts.refundSweepStopped,
  });
  // These two tokens belong to a case. Keep their old compatibility paths untouched,
  // but don't turn a token in the order column into the common headline.
  const refundStatus = facts.refundStatus === "manual_settled" || facts.refundStatus === "failed"
    ? null
    : facts.refundStatus;
  const refund = refundViewOf({ ...facts, refundStatus, state }, { moneyOutcome });
  const replacesRefusal = (refund.kind === "partial" || refund.kind === "settled") && refund.replacesRefusal;
  const ordinary = state && orderStatusView(state, {
    ...cancellation,
    // If we can show the refund separately, the cancellation doesn't need to
    // repeat the cancellation event's earlier refund report.
    ...(state.headline === "cancelled" && refund.kind !== "silent" && refund.kind !== "refused"
      ? { cancelledRefunded: null } : {}),
    cashOnDelivery,
    moneyOutcome,
    refundAmountReplacesRefusal: replacesRefusal,
    refundMethod: facts.refundMethod,
    refundSweepStopped: facts.refundSweepStopped,
    totalMajor: facts.total,
  });
  // A refund is about the payment, not what ended the order. Keep the cause
  // as the headline; the buyer retains its existing refund details.
  if (state?.headline === "cancelled" && ordinary) {
    const refundSentence = refund.kind === "partial"
      ? refund.line ?? partialRefundSentence(formatEgp(refund.amount), formatEgp(facts.total))
      : refund.kind === "settled" || refund.kind === "status" ? refund.line : null;
    return {
      label: ordinary.label,
      sentence: ordinary.sentence,
      buyerUpdate: ordinary.buyerUpdate,
      ...(refundSentence ? { refundDetail: { sentence: refundSentence, buyerUpdate: true } } : {}),
    };
  }
  // A disputed or clawed-back payment outranks the delivery step.
  //
  // It did not, and the two screens paid for it differently. A shipped order whose log says the
  // payment was disputed kept the step's word - "Shipped" - with the money fact left to the
  // detail readings: fine on the page, whose refund block says the bank took the money, and a
  // plain shipping state on the list, the one surface with no block under it. A row with no log
  // at all answered "we cannot show this order's status" about an order whose own refund column
  // says "disputed", which is worse than the bare word it replaced.
  //
  // The words are the refund vocabulary's own, so nothing new is said: the label is the disputed
  // label the list printed before this cut, and the sentence is whichever the refund reader
  // already selected for this row (the loss line, the in-flight line, the stamp or the hold).
  // The money fact rides in refundDetail rather than in `sentence`, because the page prints it in
  // its refund block already and the step's own sentence still needs the sentence slot: a buyer
  // looking at a shipped order still has to be told the parcel left the shop.
  if (moneyOutcome.kind === "taken_back_by_bank" || moneyOutcome.kind === "disputed_open" || state?.moneyState === "disputed") {
    const moneySpeaks = refund.kind === "status" || refund.kind === "settled" || refund.kind === "partial";
    const moneySentence = (moneySpeaks ? refund.line : null) ??
      (moneyOutcome.kind === "taken_back_by_bank" ? CHARGEBACK_LOST_LINE : refundLineFor("disputed"));
    return {
      label: moneySpeaks ? refund.label : refundLabelFor("disputed"),
      // Only the step's own sentence survives in the slot, and a row with no log keeps the
      // sentence that says why its progress is missing rather than losing it to this arm.
      sentence: ordinary?.sentence ?? ORDER_HEADLINE_UNAVAILABLE.sentence,
      buyerUpdate: ordinary?.buyerUpdate ?? false,
      refundDetail: { sentence: moneySentence, buyerUpdate: true },
    };
  }
  if (!cashOnDelivery) {
    // The buyer already uses the fold's partial sentence where no column-based
    // figure is available. A bare "refunded" token must not turn that into a
    // whole refund. The more involved case of independently verified movements
    // stays outside this cut.
    const bareRefundTokenOverPartial = refund.kind === "status" && refund.status === "refunded" &&
      state?.moneyState === "partly_refunded" && !settledReachesTotal(facts.refundSettledMinor, facts.total);
    if ((refund.kind === "silent" || bareRefundTokenOverPartial) && state?.moneyState === "partly_refunded") {
      const totalMinor = toMinorUnits(facts.total);
      const sentence = totalMinor !== null && totalMinor > 0
        ? ordinary?.lines.find((line) => line !== STATE_MAY_BE_BEHIND_LINE)
        : undefined;
      if (sentence) return {
        label: settledReachesTotal(state.refundedMinor, facts.total) ? refundLabel("refunded") : partialRefundLabel,
        sentence,
        buyerUpdate: true,
      };
      if (ordinary) return { label: ordinary.label, sentence: ordinary.sentence, buyerUpdate: ordinary.buyerUpdate };
    }
    if (refund.kind === "settled" || (refund.kind === "status" && refund.status !== "disputed" && refund.status !== "failed")) {
      return { label: refund.label, sentence: refund.line, buyerUpdate: true };
    }
    if (refund.kind === "partial") {
      return {
        label: refund.label,
        sentence: refund.line ?? partialRefundSentence(formatEgp(refund.amount), formatEgp(facts.total)),
        buyerUpdate: true,
      };
    }
  }
  if (!ordinary) return ORDER_HEADLINE_UNAVAILABLE;
  if (state?.headline === "refunded" && ordinary.sentence) {
    return { label: refundLabel("refunded"), sentence: ordinary.sentence, buyerUpdate: true };
  }
  // Keep buyer-addressed instructions on the buyer's detail. They must not tell
  // the seller that the seller pays at the door or that the seller raised a case.
  const cashDueOnArrival = state?.moneyState === "unpaid" &&
    (state.paymentTerms === "cod" || (state.paymentTerms === null && cashOnDelivery));
  const buyerOnlyPlacedCopy = state?.headline === "placed" &&
    (state.problemResolved || cashDueOnArrival);
  if (state?.headline === "problem_reported" || buyerOnlyPlacedCopy) {
    return { label: ordinary.label, sentence: "", buyerUpdate: false };
  }
  return { label: ordinary.label, sentence: ordinary.sentence, buyerUpdate: ordinary.buyerUpdate };
}

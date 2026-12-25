import { formatEgp, toMinorUnits } from "./currency";
import { moneyOutcomeOf } from "./money-outcome";
import { orderStatusView, STATE_MAY_BE_BEHIND_LINE, type DerivedOrderState, type OrderStatusContext } from "./order-state";
import { deliveryLabelOf, isDeliveryStatus } from "./delivery-status";
import { orderStatusLabel } from "./order-status";
import { isCashOnDelivery } from "./payment-method";
import { BUYER_CHARGEBACK_LOST_LABEL, BUYER_DISPUTED_OPEN_SENTENCE, CHARGEBACK_LOST_LINE, partialRefundSentence, refundLabelFor, refundLineFor, settledReachesTotal } from "./refund-copy";
import { partialRefundLabel, refundLabel, refundViewOf } from "./refund-status";

/** Public display copy only. Never a transition, eligibility decision or money input. */
export type OrderHeadlineView = Readonly<{
  label: string;
  sentence: string;
  /** This sentence is addressed to the buyer, not the person reading the seller's list. */
  buyerUpdate: boolean;
  refundDetail?: Readonly<{ sentence: string; buyerUpdate: boolean }>;
  /**
   * The label came from the row's own record rather than from a live state, so the sentence is
   * the one that says what the record can and cannot show.
   *
   * A field rather than a comparison against this module's copy of the sentence: the payload is
   * built by the service and read by a bundle that may be days older, so a surface keying on the
   * text would go quiet the first time one word of the sentence changed on the other side, and
   * quiet is the pre-fix state (row 2873).
   */
  recordStep?: true;
  /**
   * The same fact as `sentence`, with no figure in it, for a surface that prints the figures
   * itself. Only the partial arm sets it today: the buyer's order page prints the settled and
   * total figures in its money block, so its status line says the state and leaves the numbers to
   * the block. Every other surface prints `sentence`, which carries them (row 2271).
   */
  stateSentence?: string;
  /**
   * The code of the sentence in `sentence`, when the arm that chose it knows which sentence it is.
   *
   * The order page renders two statements about one order's money - this headline's and the money
   * block's - and the only way it can tell "one fact" from "two facts" is by comparing codes. The
   * service used to send the sentence and drop its code, so on every order it answered, the
   * comparison was "unknown" and the page printed both: the same fact twice, one copy without the
   * figure, which is what row 2873 documented one screen over.
   *
   * Absent wherever the sentence is not the status view's own - a refund reader's line, a record
   * step, the empty buyer-only copy - because those have no code a block can be compared against.
   * Absent means "not comparable", and not comparable prints both, which is the safe direction: a
   * sentence dropped because it could not be identified reads as fine and is not.
   */
  key?: string;
}>;

/**
 * The limit the page states on a legacy row: no progress, because there is no history to show one
 * from. It makes one claim and not two - it says what the page cannot show, and nothing about what
 * the row's columns say - which is why it is the sentence for every legacy arm that already names
 * the fact in its label.
 *
 * The words are the ones ORDER_HEADLINE_UNAVAILABLE already carried, character for character: this
 * names them, it does not reword them. A row that shows "We cannot show this order's status." is
 * not this cut's surface, and its sentence is not this cut's copy to move.
 */
export const LEGACY_NO_PROGRESS_SENTENCE =
  "This order was placed before we started keeping its history, so we cannot show its progress on this page.";

export const ORDER_HEADLINE_UNAVAILABLE: OrderHeadlineView = {
  label: "We cannot show this order's status.",
  sentence: LEGACY_NO_PROGRESS_SENTENCE,
  buyerUpdate: false,
};

type RefundFacts = Parameters<typeof refundViewOf>[0];

/**
 * What the page says about an order that has no history to fold.
 *
 * The sentence states a limit of the page as a limit, not as a denial: the row's own delivery
 * column still has a step, and a step the record states is a fact in its own right rather than
 * a guess. What is missing is the progress - the log that would say when it got there.
 */
export const LEGACY_RECORD_SENTENCE =
  "This order is from before we started keeping its history, so this is the step its record shows rather than its progress.";

/**
 * The headline for a row the fold cannot answer, when the row's own column can.
 *
 * ORDER_HEADLINE_UNAVAILABLE used to be the answer for every row with no log, and #1634 wrote
 * that down as a rule: "a row the server could not classify carries no headline, and the list
 * answers it with ORDER_HEADLINE_UNAVAILABLE rather than falling back to the status column."
 * That was right about the row it was written for - a row whose column also says nothing, where
 * the fallback would be a guess dressed as an answer - and wrong as a general rule, because a
 * legacy row whose column says "Shipped" is not unclassified: the fold has nothing and the
 * column has something. The constant keeps the row whose column is silent too; this is the row
 * where a fact exists and the page refused to say it.
 */
export const recordStepHeadline = (
  deliveryStatus?: string | null,
  status?: string | null,
): OrderHeadlineView | null => {
  // The status column outranks the delivery column, and it is not a preference: it is what the
  // rest of this screen already does. After #2578 the late line and the estimate are both
  // answered from the status ahead of the delivery column, so a headline that answered from the
  // delivery column first would be the one part of the page disagreeing with the others.
  //
  // The row this is for: a legacy order with no event log whose delivery column still says
  // Shipped and whose status column says Cancelled. The fold has nothing, the delivery column has
  // a step, and the page printed "Shipped" directly above "This order was cancelled, so there is
  // nothing to claim for." - two lines contradicting each other. The step is what the row's
  // delivery column last said, not what became of the order; the status column is what became of
  // it, so on this row the headline is the status.
  //
  // The sentence on this arm is the page's own limit sentence and not the record sentence, because
  // the label above it is no longer a step. The record sentence says "this is the step its record
  // shows rather than its progress", which was written for the delivery-column arm below - a row
  // whose column holds a step, where the step is a fact the record states. With "Cancelled" over
  // it, that sentence would call a cancellation a step: the same contradiction this arm exists to
  // remove, one line quieter. This sentence claims only what is still true here - the page has no
  // history to show progress from - so the label states the fact and the sentence states the limit.
  //
  // Every row where the status agrees with the delivery column keeps the step's own label and the
  // record sentence, below.
  if (status === "Cancelled") {
    return {
      label: orderStatusLabel(status),
      sentence: LEGACY_NO_PROGRESS_SENTENCE,
      buyerUpdate: false,
      recordStep: true,
    };
  }
  return isDeliveryStatus(deliveryStatus)
    ? { label: deliveryLabelOf(deliveryStatus), sentence: LEGACY_RECORD_SENTENCE, buyerUpdate: false, recordStep: true }
    : null;
};

/** Use the existing buyer readings and words. The new precedence table is not applied here. */
export function orderHeadlineForScreen(
  state: DerivedOrderState | null,
  facts: RefundFacts,
  cancellation: Pick<OrderStatusContext, "cancelledBy" | "cancelledCause" | "cancelledRefunded"> = {},
  /**
   * The facts about this row that the fold cannot carry, so the caller passes them.
   *
   * `deliveryStatus` is the row's own column, read only where the fold has nothing to say.
   * `refundHandPaid` is the window the fold has one state for: a refund the provider is completing
   * and a refund the queue has taken over both read `refund_pending`, and only the row's own
   * `refundStatus` says which. It reaches `refundViewOf`, which chooses the sentence, and the state
   * view, which chooses the money line, so the headline and the line under it cannot describe one
   * payout differently.
   */
  record: { deliveryStatus?: string | null; status?: string | null; refundHandPaid?: boolean } = {},
  /**
   * Who is reading. `buyer` opts into the two buyer-only sentences in the disputed arm; everything
   * else - the seller's list, the seller's dashboard badge, the admin's list - keeps the vocabulary
   * it had. The default is the staff reading on purpose: a caller that has not said who it is must
   * not silently receive the buyer's copy.
   */
  audience: "buyer" | "staff" = "staff",
): OrderHeadlineView {
  const cashOnDelivery = isCashOnDelivery(facts.paymentMethod);
  // The row's own money columns, where the caller's facts carry them: the fold answers what this
  // order's writers did, and a refund that moved with no event behind it leaves it saying `unpaid`.
  // Read here rather than re-derived, so the headline and the money line under it take one answer.
  // No cast: the fields are on the facts type, so a caller that drops one is a compile error at the
  // caller rather than an `undefined` that reads as "no refund" at the reader.
  const moneyOutcome = moneyOutcomeOf({
    cashOnDelivery,
    moneyState: state?.moneyState,
    refundStatus: facts.refundStatus,
    refundSweepStopped: facts.refundSweepStopped,
    refundedMinor: facts.refundedMinor,
    refundSettledMinor: facts.refundSettledMinor,
    // The house helper prices this against the settled figure, and it expects the payload's own
    // major units - the same units `total` is already in.
    totalMajor: facts.total ?? null,
    refundUnattributedAt: facts.refundUnattributedAt,
  });
  // These two tokens belong to a case. Keep their old compatibility paths untouched,
  // but don't turn a token in the order column into the common headline.
  const refundStatus = facts.refundStatus === "manual_settled" || facts.refundStatus === "failed"
    ? null
    : facts.refundStatus;
  const refund = refundViewOf(
    { ...facts, refundStatus, state },
    { moneyOutcome, refundHandPaid: record.refundHandPaid === true },
  );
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
    // The same fact the refund reader above takes, so the sentence and the money line under it
    // answer the same window.
    refundHandPaid: record.refundHandPaid === true,
    // The provider could not be read and the log still calls the refund partial. Passed in for the
    // same reason as the line above: the fold cannot see the column, and the arm that prints the
    // settled figure is the one that has to stop at it.
    refundUnconfirmed: refundStatus === "unverified",
    // The row's own column, passed for the one thing the fold cannot do: veto the before-delivery
    // sentence when the column says the parcel was delivered. It never chooses the step.
    deliveryStatusColumn: record.deliveryStatus ?? null,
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
      key: ordinary.key,
      // No state sentence here: on a cancelled order the cause stays the status line and the buyer
      // reads the refund below it in `refundDetail`, which is the arrangement this arm documented
      // before the partial arm got a state-only form.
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
    // The buyer's copy of the open-dispute line. The reader's own sentence reaches this arm through
    // `refund.line` as well, so the substitution is made on the sentence rather than on which source
    // filled it: for the buyer, the disputed line is the one that may not claim the bank is already
    // taking the money back, and every other line passes through untouched.
    const sentenceForReader =
      audience === "buyer" &&
      moneyOutcome.kind !== "taken_back_by_bank" &&
      moneySentence === refundLineFor("disputed")
        ? BUYER_DISPUTED_OPEN_SENTENCE
        : moneySentence;
    // Three sources can fill the sentence slot on this arm, and the field that names the record
    // step has to follow whichever one did. Chained as `??` it served the record sentence with no
    // field whenever a disputed row had no log, which is a card that prints nothing (row 2873),
    // so the source is named here rather than chained.
    const stepView = recordStepHeadline(record.deliveryStatus, record.status);
    const sentenceSource = ordinary ? "state" as const : stepView ? "record" as const : "unavailable" as const;
    return {
      // The buyer's word for a chargeback the bank has already decided, and the open word for
      // everything else. The payload proves which one this is - `refundSweepStopped` is
      // "chargebackLoss" exactly when a loss was recorded - and this label used to ignore it while
      // the sentence beside it read it, so a buyer whose bank had ruled was still told "Payment
      // disputed". Seller and admin vocabulary is untouched.
      label: moneyOutcome.kind === "taken_back_by_bank" && audience === "buyer"
        ? BUYER_CHARGEBACK_LOST_LABEL
        : moneySpeaks ? refund.label : refundLabelFor("disputed"),
      // Only the step's own sentence survives in the slot, and a row with no log keeps the
      // sentence that says why its progress is missing rather than losing it to this arm.
      sentence: sentenceSource === "state"
        ? ordinary!.sentence
        : sentenceSource === "record"
          ? stepView!.sentence
          : ORDER_HEADLINE_UNAVAILABLE.sentence,
      buyerUpdate: ordinary?.buyerUpdate ?? false,
      // The code follows the sentence slot: only the status view's own sentence has one the money
      // block can be compared against.
      ...(sentenceSource === "state" ? { key: ordinary!.key } : {}),
      ...(sentenceSource === "record" ? { recordStep: true as const } : {}),
      refundDetail: { sentence: sentenceForReader, buyerUpdate: true },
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
      if (ordinary) return { label: ordinary.label, sentence: ordinary.sentence, buyerUpdate: ordinary.buyerUpdate, key: ordinary.key };
    }
    if (refund.kind === "settled" || (refund.kind === "status" && refund.status !== "disputed" && refund.status !== "failed")) {
      return {
        label: refund.label,
        sentence: refund.line,
        buyerUpdate: true,
        // The hand-payout partial is the one status row carrying a state form: its money block says
        // "Refund owed", so a page with the figures on screen takes a line that agrees with them
        // instead of the sentence that repeats them (row 2271).
        ...(refund.kind === "status" && refund.stateLine ? { stateSentence: refund.stateLine } : {}),
      };
    }
    if (refund.kind === "partial") {
      return {
        label: refund.label,
        sentence: refund.line ?? partialRefundSentence(formatEgp(refund.amount), formatEgp(facts.total)),
        buyerUpdate: true,
        // The buyer's page prints the two figures in its money block, so the status line says the
        // state and the block says the numbers. A list has no block and keeps `sentence`.
        stateSentence: refund.stateLine,
      };
    }
  }
  if (!ordinary) return recordStepHeadline(record.deliveryStatus, record.status) ?? ORDER_HEADLINE_UNAVAILABLE;
  if (state?.headline === "refunded" && ordinary.sentence) {
    return { label: refundLabel("refunded"), sentence: ordinary.sentence, buyerUpdate: true, key: ordinary.key };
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
  return { label: ordinary.label, sentence: ordinary.sentence, buyerUpdate: ordinary.buyerUpdate, key: ordinary.key };
}

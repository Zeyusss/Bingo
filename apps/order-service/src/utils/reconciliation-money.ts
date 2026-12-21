// Whether the money on a stamped order has already gone back, and how much of it.
//
// The clear route completes the order it clears, and completing an order whose
// payment was refunded delivers it for money the buyer has had returned. Nothing
// stopped that: a hand refund in the payment provider writes no status on the
// order, and the clear's guard is on the order's status and the stamp, so the
// claim still matched.
//
// Refusing is only half of it. A stamped order whose money has gone back in full
// can never be completed, so a refusal alone leaves it in the queue for good, and
// the stamp is what keeps it out of the lifecycle sweeps, so the row cannot leave
// on its own either. The clear has to state the outcome in the same write:
// completed, or closed as Cancelled with the refund on its record. Which of the
// two it is depends on how much of the order came back, so this decides full from
// partial from untouched, and a partial is refused rather than closed.
//
// Two sources, because either can be the only one that knows: the order's own
// record (a case decision or a refund webhook writes refundedMinor and
// refundStatus), and the provider, asked directly for the charge's refunds. A
// provider that cannot be asked answers "unknown", and that is not the answer
// "nothing came back" - it is no answer at all. The order's own record is read
// first and decides the row whenever it says anything; when it says nothing, the
// unanswered question refuses the clear instead of letting it through (row 1168:
// a rail with no refund listing completed the order with the question never put).
// A provider "succeeded" is proof the whole order came back: refundStateAtProvider
// answers that only when the settled refunds cover the order's own share.
//
// The provider's answer arrives as a reading, not a state (rows 1190 and 1196): one
// "unknown" covered six situations, so a sentence shown for all of them could not name
// the one an operator was looking at, and the live-partial shape - where the provider
// holds this order's money in an amount - was flattened before the sentence was chosen.
// The reading carries the cause, and the amount when there is one.
import { paymentMethodWordOf } from "@packages/utils/payment-copy";
import { REFUND_DECIDED_STATES, owedAgainstRecordedCapMinor } from "@packages/utils/order-status";
import { chargebackLossRecorded } from "@packages/utils/reconciliation-chargeback";
import { formatEgp } from "@packages/utils/currency";
import { isRefundState, stateOf } from "@packages/utils/refund-in-flight";
import { assertNever } from "./assert-never";
import type {
  RefundAnswerUnattributable,
  RefundProviderReading,
  RefundQuestionUnaskable,
} from "./processRefund";

// The order's total in minor units, the same conversion orderTotalMinor makes.
// Kept local rather than imported: that module pulls in the prisma client at load,
// and this one has to stay a pure decision the specs can call without a database.
const totalMinorOf = (total?: number | null) => Math.round(Number(total ?? 0) * 100);

// Every state that means a refund decision already exists on this order, and the
// comment on it, live in the shared status module: the admin reconciliation queue
// asks the same question of the row it is about to complete, and a second copy of
// this list is a second answer to it.
export { REFUND_DECIDED_STATES };

// The shared formatter, not a fourth spelling of the same figure: an admin reads
// these sentences beside a column that now prints through the same function, and
// "EGP 300.00" next to "300.00 EGP" is how two figures for one order look different.
const money = (minor: number) => formatEgp(minor / 100);

export type RefundOutcome =
  // Nothing has gone back, and that is known: the provider answered that it holds no
  // refund for this order and the record shows none. A provider that could not be asked
  // is not this case - it is "unaskable", below.
  | { kind: "none" }
  | {
      kind: "refunded_in_full";
      refundedMinor: number;
      totalMinor: number;
      /** What the order's record should carry about the money that came back. */
      note: string;
      /** Why a completion is refused even though the row can be closed. */
      completionRefusal: string;
    }
  | {
      kind: "refused";
      reason:
        | "partial"
        /** Row 1196: the provider holds this order's money in part, and says how much. */
        | "partial_at_provider"
        | "in_flight"
        /** The order records money it still owes the buyer, so no amount on it has left. */
        | "owed_to_buyer"
        | "refunded_without_amount"
        | "unknown_amount"
        | "unrecognised_refund_status"
        /** Row 1190: the question could not be put. */
        | "unaskable"
        /** Row 1190: the provider answered, and the answer cannot be tied to this order. */
        | "unattributable";
      completionRefusal: string;
      /**
       * On the two arms that are a question rather than an answer, which question and why
       * it could not be settled. Present on exactly those two: a caller that has to say
       * what is still open - the clear's composed refusal - reads it from the value instead
       * of matching the sentence, so rewording the copy cannot change what it says.
       */
      cause?: RefundQuestionUnaskable | RefundAnswerUnattributable;
    };

/**
 * What the order's own record says, or null when it says nothing and the provider's answer
 * is what is left to decide on.
 *
 * Split out because two of the reading's states decide before the record is read (a full
 * refund at the provider, and a refund in flight) and the rest read it first. Keeping the
 * record in one place is what makes that order readable, and it is the same order it had
 * when this was one run of if-statements.
 */
// The debt's sentence, from the one place that computes what is still owed (the netted figure,
// not the raw column - see owedAgainstRecordedCapMinor). Shared by the two arms that read the
// debt so the words cannot differ between them.
const owedToBuyerRefusal = (owed: number, recorded: number, totalMinor: number): RefundOutcome => ({
  kind: "refused",
  reason: "owed_to_buyer",
  // The comparison is only printed when there is a total to compare against: a row with no total
  // reading "against 0.00 of the 0.00 refunded" names two figures that say nothing, and the fact
  // that matters - money is owed - does not depend on them.
  completionRefusal:
    totalMinor > 0
      ? `This order still owes ${money(owed)} to the buyer, against ${money(recorded)} of the ${money(totalMinor)} refunded. The clear cannot close the order as refunded until the buyer is paid.`
      : `This order still owes ${money(owed)} to the buyer, and it records no total to compare that against. The clear cannot close the order as refunded until the buyer is paid.`,
});

const refundRecordOutcome = (
  order: {
    refundStatus?: string | null;
    refundedMinor?: number | null;
    /** What the order still owes the buyer, written by the expiry writer when it commits a refund. */
    refundOwedMinor?: number | null;
    /** Money that actually moved, as opposed to money committed (order-refund-record.ts:47). */
    refundSettledMinor?: number | null;
    /** Where the settled marker stood when the cap was written (row 1300). */
    refundSettledBaseMinor?: number | null;
    total?: number | null;
    /**
     * The bank's loss record, written only by the lost-chargeback close (reconciliation.ts).
     *
     * Read here because of when the word "disputed" is written: the dispute handler writes it on
     * the outcome where the question is closed - the bank ruled and the platform lost - and it
     * stays on the row until a person records the loss on the reconciliation queue. A sentence in
     * the present tense over a row that carries this record tells a person the bank is still
     * deciding a payment it has already taken.
     */
    chargebackLostAt?: Date | string | null;
    chargebackLostMinor?: number | null;
  },
  totalMinor: number,
  recorded: number,
  status: string,
): RefundOutcome | null => {
  // Without a total there is nothing to compare what came back against, so no
  // amount can be called full - and "Cancelled" on a partial overstates what the
  // buyer got, which is the same class of wrong statement as a false note.
  const known = totalMinor > 0;

  // The debt decides before the recorded amount does, and it is read OUTSIDE the `recorded > 0`
  // block on purpose. An order that records money owed to the buyer must not complete on a
  // provider answer of "nothing came back": `refundOwedMinor` is a statement that this order owes
  // a person money, the admin queue calls that row "Refund on record" (hasRefundOnRecord counts
  // the column) and the refunds queue refuses on it - so a clear that completed it would be the
  // one route in the product disagreeing with every other one about the same fact. The shape is
  // not hypothetical: the cancel door writes the cap with no recorded amount (order-cancel.ts,
  // and its own comment in orders.ts:8003-8006 says a row is queued with refundOwedMinor and no
  // amount). Refusing is also the safe direction - a refused close keeps the row visible, a
  // completed order with money still owed makes it disappear.
  const owedFirst = owedAgainstRecordedCapMinor(order);
  if (owedFirst > 0) return owedToBuyerRefusal(owedFirst, recorded, totalMinor);

  if (recorded > 0) {
    // A recorded amount is not the same fact as money that left. The expiry writer
    // (settle-pending-refund.ts: the day-old branch and the cash branch) writes the whole
    // total into refundedMinor on an order whose refund a person still owes the buyer, and
    // says so in its own comment: "A person owes this money, so the order records the
    // amount committed". Read as an amount that came back, that figure answers
    // refunded_in_full, and the clear cancels the order and stamps a note into refundNote
    // saying the money was refunded on an order where nothing has been refunded.
    //
    // The debt is checked first because it is the writer's own statement of the debt and it
    // still holds if the status was later flipped to "refunded" with the debt left on the
    // row. The status arm names every decided state except "refunded", which cannot be
    // refused here: "refunded" beside a recorded amount is the arm below, and that is the
    // one the clear's main path needs. Moving the decided-states arm above this block
    // instead would refuse every refunded order as in_flight, because the list includes
    // "refunded" as well.
    // The debt is the arithmetic every other reader uses, not the raw column, and the
    // column is not the figure to send on either shape a row can have:
    //
    // - A LEGACY row written before the base existed carries the whole order total in
    //   `refundOwedMinor` beside a settled marker - 300.00 owed beside 200.00 settled -
    //   so the column alone names money nobody can act on, and the answer is 100.00.
    // - The CURRENT expiry writer computes the debt first and writes it: for the same
    //   starting example it records 100.00 in `refundOwedMinor` and stamps the marker it
    //   stood at as the base (settle-pending-refund.ts:313, :519-524, and the cash manual
    //   branch at :806-810), so the cap is already the answer and the base keeps a later
    //   settle from being subtracted twice.
    //
    // `owedAgainstRecordedCapMinor` answers 100.00 on both, which is the point of asking
    // it here. It keeps no view on the status, which is what this arm needs: it runs
    // before the status arm precisely because a row can read "refunded" with the debt
    // still on it.
    // The only field that separates money that moved from money committed (order-refund-record
    // .ts:47), and it has to be read here because a settled partial beside a decided status is
    // reachable: case-decision increments refundedMinor and order-refund-record moves this marker
    // without touching refundStatus. A sentence that called the whole recorded figure committed
    // would be false on that row, so the figure is named wherever it is non-zero.
    const settled = Number(order.refundSettledMinor ?? 0);
    const settledClause =
      settled > 0
        ? `${money(settled)} of that has settled; the rest is committed and has not moved.`
        : "No settled amount is recorded on it, so the figure is the amount committed rather than money known to have moved.";
    if (status && status !== "refunded" && isRefundState(status, REFUND_DECIDED_STATES)) {
      return {
        kind: "refused",
        reason: "in_flight",
        // The loss record outranks the status word. "disputed" is written when the bank has
        // already ruled and the platform lost, so on a row carrying the loss the present tense
        // names a decision that has been made: the money is with the buyer, and what is left is a
        // person recording what the bank took.
        completionRefusal:
          status === "disputed"
            ? chargebackLossRecorded(order)
              ? `This order records ${money(recorded)} of the ${money(totalMinor)} refunded and its payment was lost to a chargeback, which is recorded on the order. The bank has already returned the money to the buyer, so there is nothing here to refund, and completing the order would deliver it for money the buyer already has back.`
              : `This order records ${money(recorded)} of the ${money(totalMinor)} refunded and its payment is under a bank dispute. The money is not ours to refund, and completing the order would deliver it for money the bank is taking back.`
            : status === "unverified"
              ? `This order records ${money(recorded)} of the ${money(totalMinor)} refunded, and the payment provider could not be read, so nobody knows yet whether that money went back. ${settledClause} The clear cannot close the order as refunded.`
              : `This order records ${money(recorded)} of the ${money(totalMinor)} refunded, and its refund status is "${status}". ${settledClause} The clear cannot close the order as refunded.`,
      };
    }
    if (!known) {
      return {
        kind: "refused",
        reason: "unknown_amount",
        completionRefusal:
          "A refund is already recorded on this order, but the order records no total, so whether the whole order came back cannot be checked.",
      };
    }
    if (recorded < totalMinor) {
      return {
        kind: "refused",
        reason: "partial",
        completionRefusal: `The money came back in part: ${money(recorded)} of the ${money(totalMinor)} taken. The order is still open, so it cannot be closed as refunded.`,
      };
    }
    // Read as refunded in full, and the clear's main path depends on it: no decided status
    // beside an amount at the total is how a refund a person recorded on the order reads.
    // The figure is weaker than it looks - refundedMinor counts money committed, not money
    // that moved; refundSettledMinor is the one that counts what moved (order-refund-record
    // .ts:47) - so this arm cannot be falsified from the row alone, and it is the same class
    // of reading as the manual bug above. It stays because the status is the fact that tells
    // the two apart: a decided status other than "refunded" is refused above this point.
    // Do not turn this into a refusal: that breaks the clear for every refund already on an
    // order's record.
    return {
      kind: "refunded_in_full",
      refundedMinor: recorded,
      totalMinor,
      note: `The order records ${money(recorded)} refunded of the ${money(totalMinor)} charged.`,
      completionRefusal:
        "A refund is already recorded on this order, so completing it would deliver an order the buyer has been paid back for.",
    };
  }

  if (status === "refunded") {
    // The status says the money went back and the order does not say how much, so
    // a close would be a guess about the buyer's money - that part is right. What
    // was wrong is the sentence: "in the refund path" told an admin money was
    // still moving when nothing was, and named no step, so the row sat in the
    // queue behind a refusal that could never change. The amount is the missing
    // fact, and it is what the sentence now says.
    return {
      kind: "refused",
      reason: "refunded_without_amount",
      completionRefusal:
        "This order is marked refunded, but no amount is recorded on it, so the clear cannot tell whether the whole order came back. Nothing is still moving: no refunded amount is recorded on this order, and this screen cannot record it.",
    };
  }

  // The values the writers put on this column, named rather than assumed to be all of
  // them: the order records a refund decision, so the clear cannot close it on that
  // record alone.
  if (status && isRefundState(status, REFUND_DECIDED_STATES)) {
    return {
      kind: "refused",
      reason: "in_flight",
      // Same read as the arm above, on the row that records no amount: the status alone cannot
      // tell a dispute the bank is still deciding from one it has decided and a person has
      // recorded.
      completionRefusal:
        status === "disputed"
          ? chargebackLossRecorded(order)
            ? "This order's payment was lost to a chargeback, which is recorded on the order: the bank has already returned the money to the buyer, so completing it would deliver the order for money the buyer already has back."
            : "This order's payment is under a bank dispute: the money is not ours to refund, and completing it would deliver an order the bank is taking the money back for."
          : status === "unverified"
            ? "This order's refund was committed and the payment provider could not be read, so nobody knows yet whether the money went back. Completing it would deliver an order whose money may already be with the buyer."
            : `This order's money is already in the refund path (${status}), so completing it would deliver an order that is being paid back.`,
    };
  }

  // Row 1133. The values a writer can put on this column are the ones named above -
  // pending, manual, manual_pending, refunded and disputed - and the empty status a row
  // written before the column existed carries. A value that is none of those is a state
  // nobody has decided the meaning of, and this arm used to pass it through to the
  // provider questions below, where an order with no recorded refund and a provider
  // holding none completes. Reading an unclassified value as "no refund" is the failure
  // this file exists to stop, so it refuses and names what has to change.
  if (status !== "") {
    return {
      kind: "refused",
      reason: "unrecognised_refund_status",
      completionRefusal: `This order records the refund status "${status}", which this check does not know, so whether the money came back cannot be told from it. Completing the order could deliver it for money the buyer has already had returned. The status has to be one this check knows before the order can be cleared.`,
    };
  }

  return null;
};

/**
 * What the money says about this order: untouched, back in full, or refused with
 * the sentence that says why.
 *
 * A switch over the reading, with assertNever in the default, rather than a run of
 * if-statements that falls through to `{ kind: "none" }`. That fall-through is how this file
 * could answer "nothing came back" for a state nobody had written an arm for - row 1168's
 * failure mode - and TypeScript would have said nothing. Now a state added to
 * RefundProviderReading without an arm here is a compile error.
 */
export const refundOutcome = (
  order: {
    refundStatus?: string | null;
    refundedMinor?: number | null;
    refundOwedMinor?: number | null;
    refundSettledMinor?: number | null;
    /**
     * Where the settled marker stood when the cap was written, read by the debt arm
     * through `owedAgainstRecordedCapMinor`. Declared here because the reader reads it:
     * the full Prisma row carries it at runtime, and a public type that omits a field the
     * arithmetic depends on lets a caller pass a row that answers differently.
     */
    refundSettledBaseMinor?: number | null;
    total?: number | null;
    /** The bank's loss record, read by the disputed arms (see refundRecordOutcome). */
    chargebackLostAt?: Date | string | null;
    chargebackLostMinor?: number | null;
    /** Named in the refusal when the rail itself is why the question could not be put. */
    paymentMethod?: string | null;
  },
  reading: RefundProviderReading,
): RefundOutcome => {
  const totalMinor = totalMinorOf(order.total);
  const recorded = Number(order.refundedMinor ?? 0);
  // Through the one normaliser: the two questions asked of this below are a membership test and an
  // equality, and a padded "refunded" misses both - the clear then refuses to close a closed order.
  const status = stateOf(order.refundStatus);
  // Without a total there is nothing to compare what came back against, so no amount can
  // be called full (the provider's "succeeded" arm reads it too).
  const known = totalMinor > 0;
  // Read once. The two arms that decide before the record is read ignore it.
  const recordOutcome = refundRecordOutcome(order, totalMinor, recorded, status);

  switch (reading.state) {
    case "inflight": {
      return {
        kind: "refused",
        reason: "in_flight",
        completionRefusal:
          "A refund on this payment is in flight at the provider, so completing the order would race the money back to the buyer.",
      };
    }

    case "succeeded": {
      if (!known) {
        return {
          kind: "refused",
          reason: "unknown_amount",
          completionRefusal:
            "The payment provider shows a refund on this payment, but the order records no total, so whether the whole order came back cannot be checked.",
        };
      }
      return {
        kind: "refunded_in_full",
        // The provider is the better record of what it paid; the order's own field
        // is not written here, it is only read.
        refundedMinor: recorded > 0 ? recorded : totalMinor,
        totalMinor,
        // The figure the order's own write keeps, which is the larger of the two: on an order
        // recording more back than it charged, the note would otherwise quote the total beside a
        // row showing a bigger number on the same screen.
        note: `The payment provider shows this order's payment refunded in full (${money(Math.max(recorded, totalMinor))}).`,
        completionRefusal:
          "The payment provider shows a refund on this payment, so completing the order would deliver it for money the buyer has had back.",
      };
    }

    case "partial": {
      if (recordOutcome) return recordOutcome;
      const settled = reading.settledMinor;
      const live = reading.liveMinor;
      const expected = reading.expectedMinor;
      const stillMoving = live > settled ? `, and ${money(live - settled)} more is still moving` : "";
      return {
        kind: "refused",
        reason: "partial_at_provider",
        completionRefusal:
          settled > 0
            ? `The money came back in part: the payment provider has returned ${money(settled)} of the ${money(expected)} taken${stillMoving}. The order's record shows no refund, so it is still open and cannot be closed as refunded, and completing it would deliver it for money the buyer has already had back.`
            : `The payment provider holds a refund of ${money(live)} on this payment, still moving, against the ${money(expected)} this order was charged. The order's record shows no refund, so whether the whole order will come back cannot be told yet, and completing it now would race money that is on its way to the buyer.`,
      };
    }

    case "unattributable": {
      if (recordOutcome) return recordOutcome;
      return {
        kind: "refused",
        reason: "unattributable",
        cause: reading.why,
        completionRefusal:
          reading.why === "no_order_total"
            ? "The payment provider holds refunds on this payment and this order records no total, so none of them can be measured against the order's share. The order's record shows no refund either, so whether any of this order's money came back cannot be told, and completing it could deliver it for money the buyer has already had returned."
            : "A live refund on this payment carries no order id, so whether it is this order's money that came back cannot be told. The order's record shows no refund either, so completing the order could deliver it for money the buyer has already had returned.",
      };
    }

    case "unaskable": {
      if (recordOutcome) return recordOutcome;
      // The word a person reads, not the stored channel.
      const rail = paymentMethodWordOf(order.paymentMethod) ?? "this payment rail";
      return {
        kind: "refused",
        reason: "unaskable",
        cause: reading.why,
        completionRefusal:
          reading.why === "rail_without_a_refund_listing"
            ? `The rail this order was paid on (${rail}) has no refund listing this check can read, so whether the payment provider has returned any of this money could not be asked. The order's record shows no refund either, so completing it could deliver it for money the buyer has already had back.`
            : reading.why === "no_payment_intent"
              ? "This order carries no payment intent, so there is no payment at the provider to ask about a refund. Its record shows no refund either, and that is not the same as nothing having come back: if money was taken for this order, it was taken without a payment this check can name. Completing it could deliver it for money the buyer has already had back."
              : "This order's record shows no refund, and whether the payment provider has returned any of this money could not be established. Completing the order could deliver it for money the buyer has already had back.",
      };
    }

    case "none":
      // The provider answered and holds no refund for this order, so the record decides
      // whatever it says, and a record that says nothing is the one "nothing came back".
      return recordOutcome ?? { kind: "none" };

    default:
      return assertNever(reading);
  }
};

/**
 * The refusal the admin reconciliation queue prints for a row, decided from the row alone.
 *
 * The queue used to compose its own sentence from the row's columns, and the two computations
 * drifted: on a legacy row the screen printed the raw `refundOwedMinor` (300.00) while this
 * route's own refusal said the order still owes 100.00, one row and one fact with two figures
 * (row 2233). The fix is that the screen prints this - the decision the clear makes - instead of
 * rebuilding it.
 *
 * Record-level on purpose, and that is what makes it affordable: it reads the order row and
 * nothing else, so a page of a hundred rows costs no provider call. The outcomes that need the
 * provider - in flight, partial at the provider, unaskable, unattributable - are not decided here;
 * they stay at the clear, which is the only place that can afford the round trip, and its error
 * message already states them.
 *
 * `null` means "the record raises no refusal": either it reads as refunded in full (the clear
 * closes it) or it says nothing and the provider decides. The caller prints nothing for a null.
 */
export const recordRefusalForQueue = (
  order: Parameters<typeof refundOutcome>[0],
): { code: string; sentence: string } | null => {
  const outcome = refundRecordOutcome(
    order,
    totalMinorOf(order.total),
    Number(order.refundedMinor ?? 0),
    stateOf(order.refundStatus),
  );
  if (outcome && outcome.kind === "refused") {
    // The `in_flight` reasons are the ones whose route context and queue context differ. At the
    // clear the provider has already been asked, so the record's own sentence is complete. On the
    // queue it has not, and the route switches on the provider reading FIRST: a row under a
    // dispute whose provider reports the whole order back is closed, not refused. So the queue's
    // sentence adds the condition that is true in every state - the one the clear actually reads -
    // rather than naming the status as though it decided the close.
    const sentence =
      outcome.reason === "in_flight"
        ? `${outcome.completionRefusal} The clear closes the order only when the payment provider confirms the whole order came back, so the close stays refused until then.`
        : outcome.completionRefusal;
    return { code: outcome.reason, sentence };
  }
  // The one shape the record answers without refusing it: money that moved, and nothing recorded
  // as a refund. The clear asks the provider here and may close the order, so this is not a
  // refusal - it is the sentence that explains why the row is in the queue at all, which every
  // row the queue lists has to carry (row 2233's rule: if the queue lists it, the server says
  // why). Without it this cell printed a bare consequence with no figures, which is the page
  // composing again with less to work with.
  const settled = Number(order.refundSettledMinor ?? 0);
  if (!outcome && settled > 0) {
    return {
      code: "settled_without_record",
      sentence: `This order records ${money(settled)} settled back to the buyer and no refunded amount, so the clear asks the payment provider whether the whole order came back before it closes anything.`,
    };
  }
  return null;
};

/**
 * Whether this outcome is an answer or the record of a question that was never settled.
 *
 * The clear route asks the capture question before a refusal that settles nothing (row
 * 1191): "the payment was never taken" answers the refund question too, so it has to speak
 * first, and a refusal that says a question could not be put must not stand in front of it.
 * A refusal that does answer - a partial, money in flight, a status this check cannot read -
 * keeps its place above the capture question, because asking capture cannot change it.
 */
export const refundQuestionUnsettled = (outcome: RefundOutcome): boolean =>
  outcome.kind === "refused" &&
  (outcome.reason === "unaskable" || outcome.reason === "unattributable");

/**
 * The provider's answer as one line for a log.
 *
 * The clear's refusal log carried the flattened state and nothing else, so the amount the
 * provider held was lost twice over - once when the state was flattened and once when the
 * line was written. This is the second half of row 1196: with the reading in hand the log
 * has the figure and the cause to print.
 */
export const describeRefundReading = (reading: RefundProviderReading): string => {
  switch (reading.state) {

    case "partial":
      return `partial (${formatEgp(reading.settledMinor / 100)} settled and ${formatEgp(reading.liveMinor / 100)} live of ${formatEgp(reading.expectedMinor / 100)})`;

    case "unaskable":
      return `unaskable (${reading.why})`;

    case "unattributable":
      return `unattributable (${reading.why})`;

    default:
      return reading.state;
  }
};

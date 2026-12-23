import type { Prisma, PrismaClient } from "@prisma/client";
import { sameNumberAsRead } from "./order-refund-record";
// What a person's decision on an expiry row does to the order. Row 1139.
//
// Until this module existed the queue row was a record and nothing else: the decide route wrote
// four columns on the row and never touched the order, so an order the sweep could not settle kept
// its stamp and stayed in the state the sweep found it in no matter what a person concluded. The
// row was somebody's work and nobody's exit.
//
// The axis is what happened to the money, because that is the axis the closed set of decisions is
// defined on (reconciliation-work-decisions). So a decision lands as whatever that fact makes true:
//
//   payment_taken       the money was taken, so the order is a sale: complete it (or, when it is
//                       already Paid, clear the stamp and leave the status alone).
//   no_payment_taken    no money was taken, so the order is not a sale: cancel it.
//   payment_refunded    the money went back, so the order is cancelled with the refund on the
//                       record. Only allowed when the order's own record already answers in full.
//   still_unknown       no landing at all: the row is held open with who looked and why.
//
// One function decides and one function writes, and the screen is built from the first, so the
// sentence a person reads and the write that follows cannot say different things. That is the
// property this module is arranged around: `planExpiryDecision` is pure and is what the queue
// renders, `applyExpiryDecision` re-plans against a fresh read and is what commits.
//
// Two rules that are not negotiable here, both of them money:
//
//   - The refund arm writes no amount. `refundedMinor` is subtracted by net revenue, the seller's
//     net and the wallet, so a figure a person asserted is indistinguishable to all of them from
//     one the provider confirmed. The guard is the refund reading's own kind, and the amount on the
//     record is read from the order, never from the request - the request carries no amount field.
//   - A refund that is only part of the total is refused, and so is one nobody can ask about. Those
//     orders go to the refund queue, which is where a partial is worked, or stay stamped, which is
//     the record that the money question is still open.
import { unset } from "@packages/libs/mongo/unset";
import { formatEgp } from "@packages/utils/currency";
import {
  WORK_ITEM_DECISIONS,
  decisionLabel,
  type WorkItemDecision,
} from "@packages/utils/reconciliation-work-decisions";
import { isCancellableDeliveryStatus } from "@packages/utils/delivery-status";
import { isRefundState, stateOf } from "@packages/utils/refund-in-flight";
import type { RefundState } from "@packages/utils/refund-copy";
import { refundOutcome, type RefundOutcome } from "./reconciliation-money";
import { chargebackLossRecorded } from "@packages/utils/reconciliation-chargeback";
import { hasRefundOnRecord } from "./refund-on-record";
import { caseHoldsTheMoney, noCaseHoldsTheMoney } from "./case-rules";
import { providerRefundWrite } from "./reconciliation-refund-write";
import { stampedOrderStatuses } from "./reconciliation-statuses";
import { ORDER_EXPIRY_QUEUE, ORDER_EXPIRY_REASON_CODES } from "./order-expiry-escalation";
import { reconciliationKindOf } from "@packages/utils/reconciliation-reason";
import { cancelOrderClaim } from "./order-cancel";
import { appendRefundSettledIn, orderTotalMinor } from "./order-refund-record";
import { releaseReservation } from "./stock-reservation";
import { captureStateAtProvider, isUnsupportedCaptureRail, type CaptureState } from "./payment-capture";

// The order facts the decision reads. A subset of the order row, stated so the queue's own select
// and the applier's read cannot drift: a field this type names and a reader forgets is a plan
// computed from a hole.
export type ExpiryOrderFacts = {
  id: string;
  status?: string | null;
  total?: number | null;
  isDeleted?: boolean | null;
  needsReconciliationAt?: Date | string | null;
  reconciliationKind?: string | null;
  refundStatus?: string | null;
  refundedMinor?: number | null;
  /**
   * What the provider has confirmed moved, which is the column revenue subtracts.
   *
   * Declared rather than read through a cast: the refund write pins this value into its own
   * guard, and a type that does not promise the column lets that pin be built from `undefined`
   * with nothing to notice. Every read of an order row selects it; the cast was the only reason
   * it looked absent.
   */
  refundSettledMinor?: number | null;
  refundOwedMinor?: number | null;
  /**
   * The bank's loss record, written only by the lost-chargeback close (reconciliation.ts).
   *
   * The decision reads it beside the status because "disputed" is the word the dispute handler
   * writes on the outcome where the bank has already ruled: the status alone cannot say whether
   * the dispute is still open, and a refusal that says the bank is deciding one it has decided
   * sends a person looking for a decision that is already made.
   */
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
  paymentMethod?: string | null;
  paymentIntentId?: string | null;
  userId?: string | null;
  /** Where the parcel is. Absent means "Ordered", and it is the line a cancellation stops at. */
  deliveryStatus?: string | null;
  /** The checkout session whose stock reservation a pending order still holds. */
  sessionId?: string | null;
  couponCode?: string | null;
  items?: { productId: string; quantity: number }[];
};

/** What the order does when the decision lands. The screen prints the sentence beside each one. */
export type ExpiryLanding =
  // payment_taken from a status the sweep stamps: completed through the clear's own call.
  | "complete"
  // payment_taken on an order already Paid: the stamp clears, nothing else on the order moves.
  | "clear_stamp"
  // no_payment_taken from a stamped pending order: Cancelled, stamp cleared in the same write.
  | "cancel"
  // payment_refunded from a stamped pending order: Cancelled with the refund on the record.
  | "cancel_refunded"
  // payment_refunded on an order already Cancelled: the refund fields are confirmed, stamp cleared.
  | "refund_recorded"
  // The order is already in the state this decision produces. No order write at all.
  | "already_completed"
  | "already_cancelled"
  | "already_refunded";

/** Why a decision did not land. Every one of these records nothing on the order. */
export type ExpiryRefusalReason =
  | "order_missing"
  // A case on the order is holding its money. The clause that says so lives in case-rules and every
  // unattended closer carries it; this path was the one that did not.
  | "case_holds_money"
  | "order_cancelled"
  | "order_paid"
  | "order_delivered"
  | "stamp_not_expiry"
  | "reservation_stuck"
  | "refund_not_full"
  | "refund_in_flight"
  | "refund_on_record"
  | "order_moved"
  | "no_buyer"
  | "stock_short"
  | "coupon_refused"
  | "row_missing"
  | "row_already_decided"
  // The four the capture read answers with. A payment_taken decision asserts a sale, and a sale is
  // not recorded on a question the provider left open - nor on a row it was never asked about,
  // which is `payment_no_intent`: the order carries no intent, so there is no answer to rest on.
  | "payment_not_captured"
  | "payment_no_intent"
  | "capture_unknown"
  | "capture_unsupported";

export type ExpiryDecisionPlan =
  | { arm: "applied"; landing: Exclude<ExpiryLanding, "already_completed" | "already_cancelled" | "already_refunded">; sentence: string }
  | { arm: "recorded"; landing: Extract<ExpiryLanding, "already_completed" | "already_cancelled" | "already_refunded">; sentence: string }
  | { arm: "refused"; reason: ExpiryRefusalReason; sentence: string }
  | { arm: "held"; sentence: string };

/** The four fields a person reads, one per decision, with the order state each produces. */
export type ExpiryDecisionOption = {
  decision: WorkItemDecision;
  label: string;
  /** What this decision does to the order, in the same words the handler will honour. */
  sentence: string;
  /** False when the handler will refuse this option for this order. */
  enabled: boolean;
  /** Why it will be refused, or null when it will not. */
  disabledReason: string | null;
  /** The amount the refund option records, in minor units. Null for every other decision. */
  refundAmountMinor: number | null;
};

// The same conversion orderTotalMinor makes. Local because reconciliation-money keeps its own
// copy unexported, and importing the prisma-loading module for a rounding rule would be worse.
const totalMinorOf = (total?: number | null) => Math.round(Number(total ?? 0) * 100);
const money = (minor: number) => formatEgp(minor / 100);

export const ORDER_MISSING_SENTENCE =
  "The order this row is about is gone, so there is nothing to decide about. Nothing was recorded.";

export const ROW_DECIDED_SENTENCE =
  "Someone else recorded a decision on this row while you were writing yours. Reload the queue.";

export const ROW_MISSING_SENTENCE =
  "This queue row no longer exists. Nothing was recorded.";

// The clear route's own words for the same three answers (reconciliation.ts), copied rather than
// re-written: an operator who reads one surface and then the other must not be told two different
// things about the same provider state.
export const PAYMENT_NOT_CAPTURED_SENTENCE =
  "The order's payment was never taken: the provider does not report its intent as succeeded, so there is no sale to stand and nothing was taken that could have been refunded. Nothing was changed and the reconciliation stamp is still on it.";

// The order never had an intent, so nothing was asked and nothing was answered. It must not borrow
// the sentence above: "the provider does not report its intent as succeeded" is a claim about a
// read that never happened.
export const NO_PAYMENT_INTENT_SENTENCE =
  "This order has no payment intent on it, so no provider was asked and there is no answer about its money. A sale is not recorded without one. Nothing was changed and the reconciliation stamp is still on it.";

export const CAPTURE_UNKNOWN_SENTENCE =
  "The provider could not be read, so whether this order's money was taken is unknown. A sale is not recorded without an answer. Nothing was changed and the reconciliation stamp is still on it.";

export const CAPTURE_UNSUPPORTED_SENTENCE =
  "The capture check is not implemented for this order's payment rail (Paymob), so whether the money was taken cannot be asked. A sale is not recorded without an answer. Nothing was changed and the reconciliation stamp is still on it.";

export const HOLD_SENTENCE =
  "Leaves the order exactly as it is, writes nothing on it, and keeps this row open with your reason so the next person sees what could not be settled.";

export const COMPLETE_SENTENCE =
  "Completes the order as Paid, takes its units and clears the stamp in the same write, and refuses instead when a payment provider does not confirm the money was taken.";

// The stamp is the record that the money question is open, so a decision that answers it clears the
// stamp in the write that answers it. Both sentences say so, because a person who is told only that
// the status changed will not know the order left the reconciliation queue.
export const CLEAR_STAMP_SENTENCE =
  "Clears the reconciliation stamp on the order and leaves its status and money fields as they are.";

export const CANCEL_SENTENCE =
  "Cancels the order, records no refund, and clears the stamp in the same write.";

const REFUND_SENTENCE = (minor: number) =>
  `Cancels the order, records the refund of ${money(minor)} that is already on its record, and clears the stamp in the same write.`;

// The figure is the larger of what the record holds and the order's total, because providerRefundWrite
// keeps that one: quoting the total beside a row showing more would understate what is on the record.
const REFUND_RECORDED_SENTENCE = (order: ExpiryOrderFacts) =>
  `Leaves the order cancelled, confirms the refund of ${money(Math.max(Number(order.refundedMinor ?? 0), totalMinorOf(order.total)))} already on its record, and clears the stamp in the same write.`;

export const ALREADY_COMPLETED_SENTENCE =
  "The order is already Paid with no stamp: records the decision on the row and writes nothing on the order.";

export const ALREADY_CANCELLED_SENTENCE =
  "The order is already cancelled with no stamp: records the decision on the row and writes nothing on the order.";

export const ALREADY_REFUNDED_SENTENCE =
  "The order already shows the refund in full and carries no stamp: records the decision on the row and writes nothing on the order.";

// Refusals. Each names the exit that does fit, because a person who is told only "no" picks the
// nearest option that works, and the nearest option here moves somebody's money.
const ORDER_CANCELLED_SENTENCE =
  "This order is cancelled. A sale cannot stand on a cancelled order and this decision cannot re-open one. If the money came back, record payment refunded instead.";

const ORDER_PAID_FOR_NOTHING_TAKEN =
  "This order is Paid. Recording that nothing was taken on a paid order is the record that later justifies taking the money back from someone who paid, so it is refused here.";

// The line the cancel route draws, in the words it uses (orders.ts:5054-5062): a refund past packing
// is a return, and returns are not built. A decision that cancelled a packed or delivered order would
// be a return recorded as a cancellation, which is a different fact about the buyer's money.
const RETURN_SENTENCE = (order: ExpiryOrderFacts) => {
  const where = String(order.deliveryStatus ?? "").toLowerCase();
  return `This order is ${where}, so a refund from here is a return and returns are not built yet. Cancelling it from this screen would record a return as a cancellation; the case and refund queues own that order, and this row stays open.`;
};

// The order's own record says its money is already in the refund path. This route starts no refund,
// so the cancel route's "already being refunded" guard is not this one's - but the write below sets
// refundStatus "refunded" unconditionally, and on an order whose record says pending or
// manual_pending that would overwrite an in-flight refund with a settled one. The status is a second
// evidence source about money that moved, and it is read before the amount is.
// "unverified" is the same in-flight refund with an unread answer: the refund was committed
// and the provider has not said whether the money went back. Writing "refunded" here would
// settle a refund nobody has seen settle.
const REFUND_IN_FLIGHT_STATUSES: readonly RefundState[] = ["pending", "manual", "manual_pending", "disputed", "unverified"];

// The loss record is read beside the status, for the reason the type says: on a row that carries
// it the bank has already returned the money, so the refusal must not tell a person the dispute is
// still being decided. The refusal itself stands either way - a decision recorded here would still
// be a refund over a payment the buyer already has back.
const REFUND_IN_FLIGHT_SENTENCE = (order: ExpiryOrderFacts, status: string) =>
  status === "disputed"
    ? chargebackLossRecorded(order)
      ? "This order's payment was lost to a chargeback, which is recorded on the order, so the buyer already has the money back and a refund recorded here would pay them twice. The case and refund queues own that order."
      : "This order's payment is under a bank dispute, so the money is not the platform's to refund and a decision here would record a refund over a clawback. The case and refund queues own that order."
    : status === "unverified"
      ? "This order's refund was committed but the payment provider has not been read, so nobody knows yet whether the money went back. Recording a refund here would settle one that may still be moving. The refund sweep keeps asking the provider, so nothing is done by hand here and this row stays open."
      : `This order's own record says its money is already in the refund path (${status}). Recording a refund here would overwrite an in-flight refund with a settled one, so the refund queue owns that order and this row stays open.`;

const PAYMENT_TAKEN_REFUND_SENTENCE =
  "A refund is recorded on this order - an amount refunded or an amount still owed back - so the money came back and this is not a sale to complete. Record payment refunded instead.";

// The stamp this row was raised about is one writer's; a different writer's stamp on the same order
// is a different question, and clearing it here would erase the only record of it. The kinds are the
// two expiry codes, stranded_payment, lost_claim, dispute and completion_refused; anything that is
// not an expiry kind is refused rather than cleared, because the queue losing a dispute stamp is
// silent and the person clearing it cannot see what they took away.
const FOREIGN_STAMP_SENTENCE = (order: ExpiryOrderFacts) => {
  const kind = String(reconciliationKindOf(order as any) ?? order.reconciliationKind ?? "unknown");
  return `The stamp on this order was written by ${kind}, not by the expiry sweep, so clearing it here would erase another question's only record. Nothing was recorded; that order is worked from its own queue.`;
};

const RESERVATION_STUCK_SENTENCE =
  "The units this order still holds could not be given back, so it was not cancelled: it keeps its stamp and this row stays open, and the next attempt retries the release. Nothing was recorded.";

const REFUND_ON_RECORD_SENTENCE =
  "A refund is recorded on this order - an amount refunded or an amount still owed back - so nothing was taken cannot be true. Record payment refunded instead.";

// Row 1463. One sentence used to serve three different facts, and it said "moved" for all of them.
// The order as read can simply be in a state this decision has nothing to do with, and no write has
// happened at all; the order can be found different from how it was read, inside the transaction;
// or a write can lose its compare-and-swap, when the only state in hand is the one read before it.
// Each says only what that call site knows.
const stateWords = (order: ExpiryOrderFacts) => {
  const status = String(order.status ?? "an unknown status");
  const stamp = order.needsReconciliationAt != null ? "still stamped" : "no longer stamped";
  return `${status} and ${stamp}`;
};

// The plan is pure and reads one order, so it cannot know anything moved: it reports the state it was
// handed, as the state it found.
const ORDER_NOT_ACTIONABLE_SENTENCE = (order: ExpiryOrderFacts) =>
  `This order is ${stateWords(order)}, so there is nothing for this decision to change. Nothing was recorded.`;

// A fresh read inside the transaction that differs from the read the plan was first made on: the
// state printed is the fresh one, so "now" is true.
const ORDER_MOVED_SENTENCE = (order: ExpiryOrderFacts) =>
  `The order moved while this decision was being recorded: it is now ${stateWords(order)}. Nothing was recorded on the order or the row; reload the queue.`;

// A write lost its compare-and-swap. The only state in hand is the one read before the write, which is
// the state the order has just left, so it is named as the state read and never as the state now.
const ORDER_MOVED_SINCE_READ_SENTENCE = (read: ExpiryOrderFacts) =>
  `The order changed while this decision was being recorded, so nothing was recorded. It was ${stateWords(read)} when it was read; reload the queue to see where it is now.`;

// The completion landed but the row could not be recorded in the same step. The order is in the
// decision's target state and the retry takes the recorded arm, which is why this is not a refusal
// of the decision - it is the sentence that tells the person to record it again.
const COMPLETION_NOT_RECORDED_SENTENCE =
  "The order was completed, but the row could not be recorded in the same step. Reload the queue and record the same decision again: it will write nothing on the order a second time.";

const NO_BUYER_SENTENCE =
  "This order has no buyer recorded, so it cannot be completed here. Nothing was recorded, and the stamp is still on it.";

const STOCK_SHORT_SENTENCE =
  "The order could not be completed: its units ran out between the check and the completion. Nothing was recorded and the stamp is still on it. If the money came back, record payment refunded instead.";

const COUPON_REFUSED_SENTENCE =
  "The order could not be completed: its coupon can no longer be applied. Nothing was recorded and the stamp is still on it.";

/** Whether the stamp on this order is one the expiry sweep wrote. */
export const isExpiryStamp = (order: ExpiryOrderFacts): boolean => {
  const kind = reconciliationKindOf(order as any);
  return (ORDER_EXPIRY_REASON_CODES as readonly string[]).includes(String(kind ?? ""));
};

// The one answer to "is there a refund on the record" lives in refund-on-record.ts, read by the
// three payment-event refund paths as well; re-exported so existing importers are unchanged.
export { hasRefundOnRecord };

/**
 * The refund reading, from the order's own record only.
 *
 * The `none` arm of refundOutcome is the provider answered "no refund here", and the function then
 * returns whatever the record says (reconciliation-money.ts:301). This route asks the provider
 * nothing on purpose - the decision is the answer, and re-asking would re-open the question the
 * person just settled - so the reading is stated as the record's and nothing else.
 */
export const refundKindOf = (order: ExpiryOrderFacts): RefundOutcome["kind"] =>
  refundOutcome(order, { state: "none" }).kind;

const refundRefusalSentence = (order: ExpiryOrderFacts): string => {
  const outcome = refundOutcome(order, { state: "none" });
  const total = totalMinorOf(order.total);
  if (outcome.kind === "refunded_in_full") return REFUND_SENTENCE(totalMinorOf(order.total));
  if (outcome.kind === "none") {
    return "This order's record shows no refund at all, so a refund cannot be recorded from this screen: nothing went back. Record payment taken or no payment taken instead.";
  }
  switch (outcome.reason) {
    case "partial":
      return `The money came back in part: ${money(Number(order.refundedMinor ?? 0))} of the ${money(total)} taken. A part cannot be recorded as the money having gone back; the refund queue owns that order.`;
    case "partial_at_provider":
    case "in_flight":
      return "A refund on this order's payment is still moving. Wait for it to settle; the refund queue owns that order.";
    case "unknown_amount":
      return "The order records a refund but no total, so whether the whole order came back cannot be checked, and a refund cannot be recorded here.";
    case "refunded_without_amount":
      return "The order's refund status says refunded but no amount is recorded, so what came back cannot be checked, and a refund cannot be recorded here.";
    case "unrecognised_refund_status":
      return "The order's refund status is one this check cannot read, so whether the money came back cannot be told, and a refund cannot be recorded here.";
    case "unaskable":
      return "Whether the payment provider has returned any of this money could not be established, and a refund cannot be asserted from this screen. The order keeps its stamp, which is the record that the money question is still open.";
    case "unattributable":
      return "A refund at the provider cannot be tied to this order, so what came back cannot be told, and a refund cannot be recorded here.";
    default:
      return "This order's record does not answer whether the money came back in full, so a refund cannot be recorded here.";
  }
};

/**
 * What one decision would do to this order, and the words for it. Pure: the queue renders it and the
 * applier executes it, so a label cannot promise a landing the handler refuses.
 */
export const planExpiryDecision = (
  order: ExpiryOrderFacts | null | undefined,
  decision: WorkItemDecision,
): ExpiryDecisionPlan => {
  if (!order || order.isDeleted) {
    return { arm: "refused", reason: "order_missing", sentence: ORDER_MISSING_SENTENCE };
  }

  const status = String(order.status ?? "");
  const stamped = order.needsReconciliationAt != null;
  const stampedStatuses = stampedOrderStatuses();

  if (decision === "still_unknown") {
    return { arm: "held", sentence: HOLD_SENTENCE };
  }

  if (decision === "payment_taken") {
    // A refund on the record means money came back. Completing the order would deliver goods for
    // money the buyer has had returned, and clearing the stamp as "payment taken" would write a sale
    // over a refund. no_payment_taken refused this shape from the start; this is the same fact.
    if (hasRefundOnRecord(order)) {
      return { arm: "refused", reason: "refund_on_record", sentence: PAYMENT_TAKEN_REFUND_SENTENCE };
    }
    // A cancelled order is not this decision's to revive: the cancel is somebody's answer already,
    // and a sale standing on a cancelled order is a delivery for money that was given back.
    if (status === "Cancelled") {
      return { arm: "refused", reason: "order_cancelled", sentence: ORDER_CANCELLED_SENTENCE };
    }
    if (stampedStatuses.includes(status)) {
      if (!stamped) {
        return { arm: "refused", reason: "order_moved", sentence: ORDER_NOT_ACTIONABLE_SENTENCE(order) };
      }
      // The same predicate the Paid and Cancelled arms already use: a stamp another writer put here
      // (a lost claim, a stranded payment) is not this queue's to clear, and completing the order
      // would clear it as a side effect of taking the money.
      if (!isExpiryStamp(order)) {
        return { arm: "refused", reason: "stamp_not_expiry", sentence: FOREIGN_STAMP_SENTENCE(order) };
      }
      // The rail this check has no implementation for is knowable from the payment method alone, so
      // the option says so on the screen instead of letting an operator press a permanent dead end
      // and learn it from the refusal. The provider read keeps its own answer; this only lets the
      // plan agree with it without asking.
      if (isUnsupportedCaptureRail(order.paymentMethod)) {
        return { arm: "refused", reason: "capture_unsupported", sentence: CAPTURE_UNSUPPORTED_SENTENCE };
      }
      return { arm: "applied", landing: "complete", sentence: COMPLETE_SENTENCE };
    }
    if (status === "Paid") {
      if (stamped && !isExpiryStamp(order)) {
        return { arm: "refused", reason: "stamp_not_expiry", sentence: FOREIGN_STAMP_SENTENCE(order) };
      }
      // Paid and stamped is real: the chargeback loss stamps without a status filter
      // (reconciliation-chargeback.ts:179-190), and the webhook's lost claim re-stamps an order it
      // then leaves pending. Clearing the stamp is the whole of this decision here - the status is
      // already what the decision says happened.
      return stamped
        ? { arm: "applied", landing: "clear_stamp", sentence: CLEAR_STAMP_SENTENCE }
        : { arm: "recorded", landing: "already_completed", sentence: ALREADY_COMPLETED_SENTENCE };
    }
    return { arm: "refused", reason: "order_moved", sentence: ORDER_NOT_ACTIONABLE_SENTENCE(order) };
  }

  if (decision === "no_payment_taken") {
    // The guard that matters. "Nothing was taken" on a paid order is the record that later justifies
    // taking the money back from someone who paid, so it is refused before anything else is looked at.
    if (status === "Paid") {
      return { arm: "refused", reason: "order_paid", sentence: ORDER_PAID_FOR_NOTHING_TAKEN };
    }
    if (hasRefundOnRecord(order)) {
      return { arm: "refused", reason: "refund_on_record", sentence: REFUND_ON_RECORD_SENTENCE };
    }
    if (stampedStatuses.includes(status)) {
      if (!stamped) {
        return { arm: "refused", reason: "order_moved", sentence: ORDER_NOT_ACTIONABLE_SENTENCE(order) };
      }
      return { arm: "applied", landing: "cancel", sentence: CANCEL_SENTENCE };
    }
    if (status === "Cancelled") {
      if (stamped && !isExpiryStamp(order)) {
        return { arm: "refused", reason: "stamp_not_expiry", sentence: FOREIGN_STAMP_SENTENCE(order) };
      }
      return stamped
        ? { arm: "applied", landing: "clear_stamp", sentence: CLEAR_STAMP_SENTENCE }
        : { arm: "recorded", landing: "already_cancelled", sentence: ALREADY_CANCELLED_SENTENCE };
    }
    return { arm: "refused", reason: "order_moved", sentence: ORDER_NOT_ACTIONABLE_SENTENCE(order) };
  }

  // payment_refunded. The in-flight status is read first: it is a statement that money is moving, and
  // a fully recorded amount beside it does not make the money settled.
  // Read through the one normaliser: a padded status is still that status, and a membership test on
  // the raw column lets a row whose refund is moving take the arm that completes the order.
  const refundStatus = stateOf(order.refundStatus);
  if (isRefundState(refundStatus, REFUND_IN_FLIGHT_STATUSES)) {
    return { arm: "refused", reason: "refund_in_flight", sentence: REFUND_IN_FLIGHT_SENTENCE(order, refundStatus) };
  }
  // One predicate, the outcome's own kind: it already folds "the provider says succeeded" and "the
  // record says the total came back" into one answer, and a second check on the raw reading state is
  // how a row ends up invisible to one of the two.
  if (refundKindOf(order) !== "refunded_in_full") {
    return { arm: "refused", reason: "refund_not_full", sentence: refundRefusalSentence(order) };
  }
  const total = totalMinorOf(order.total);
  if (status === "Paid") {
    // A Paid order whose money went back in full and is left at Paid keeps deliveryStatus "Ordered"
    // and stays in the undelivered queue, so the goods still ship: every money reader stays correct
    // (they filter on Paid and subtract the refund) and the parcel is the loss nothing reads. The
    // clear's own full-refund arm already cancels a Paid stamped order, so this route cancels it too,
    // up to the same line the cancel route draws.
    if (!stamped) {
      return { arm: "refused", reason: "order_moved", sentence: ORDER_NOT_ACTIONABLE_SENTENCE(order) };
    }
    if (!isCancellableDeliveryStatus(order.deliveryStatus)) {
      return { arm: "refused", reason: "order_delivered", sentence: RETURN_SENTENCE(order) };
    }
    return { arm: "applied", landing: "cancel_refunded", sentence: REFUND_SENTENCE(total) };
  }
  if (status === "Cancelled") {
    return stamped
      ? { arm: "applied", landing: "refund_recorded", sentence: REFUND_RECORDED_SENTENCE(order) }
      : { arm: "recorded", landing: "already_refunded", sentence: ALREADY_REFUNDED_SENTENCE };
  }
  if (stampedStatuses.includes(status)) {
    if (!stamped) {
      return { arm: "refused", reason: "order_moved", sentence: ORDER_NOT_ACTIONABLE_SENTENCE(order) };
    }
    return { arm: "applied", landing: "cancel_refunded", sentence: REFUND_SENTENCE(total) };
  }
  return { arm: "refused", reason: "order_moved", sentence: ORDER_NOT_ACTIONABLE_SENTENCE(order) };
};

/**
 * The four options for one row, in the order the screen shows them.
 *
 * Refused options stay in the list with their reason attached rather than disappearing: a person who
 * cannot see why an option is gone picks the nearest one that works, and on this screen the nearest
 * one moves somebody's money.
 */
export const expiryDecisionOptions = (order: ExpiryOrderFacts | null | undefined): ExpiryDecisionOption[] =>
  WORK_ITEM_DECISIONS.map((decision) => {
    const plan = planExpiryDecision(order, decision);
    const refundAmountMinor =
      decision === "payment_refunded" && plan.arm !== "refused" && order ? totalMinorOf(order.total) : null;
    return {
      decision,
      label: decisionLabel(decision),
      sentence: plan.sentence,
      enabled: plan.arm !== "refused",
      disabledReason: plan.arm === "refused" ? plan.sentence : null,
      refundAmountMinor,
    };
  });

/** What a completion attempt came back as. The callback owns the try/catch, this module owns the words. */
export type ExpiryCompletionRefusal = "no_buyer" | "stock_short" | "coupon_refused";
export type ExpiryCompletion = { completed: boolean; refusal?: ExpiryCompletionRefusal };

export type ExpiryDecisionDeps = {
  /**
   * The client the applier reads and opens its transactions on, named by what this module uses of
   * it rather than as `PrismaClient`. A dep that named the whole client would refuse every test
   * double that models three delegates, and one that said `any` refused nothing: the three members
   * below are the ones this module reads, so a caller that hands it something else is told so.
   */
  prisma: Pick<PrismaClient, "$transaction" | "orders" | "reconciliation_work_items">;
  /**
   * Completes a stamped order through the clear's own call, which opens its own transaction and
   * takes stock. It cannot be nested inside the applier's transaction, which is why it arrives as a
   * callback: the ordering (complete first, record second) is this module's, the call is the
   * controller's, and neither owns both.
   */
  completeOrder: (
    order: ExpiryOrderFacts,
    context: { now: Date; actorId: string; note: string },
  ) => Promise<ExpiryCompletion>;
  logger?: { warning: (message: string) => void };
  /**
   * Asks the provider what became of the order's payment. A seam rather than a direct call so a case
   * can answer without a provider; the default is the function the clear route calls, so production
   * asks the same question in the same words.
   */
  readCaptureState?: (order: {
    id?: string;
    paymentMethod: string | null;
    paymentIntentId: string | null;
  }) => Promise<CaptureState>;
};

export type ApplyExpiryDecisionInput = {
  orderId: string;
  decision: WorkItemDecision;
  actorId: string;
  note: string;
  now: Date;
};

/**
 * The result, flat rather than a union, because every caller wants the same five facts and one of
 * them - the arm that ran - goes straight into the audit row.
 */
export type ExpiryDecisionResult = {
  arm: "applied" | "recorded" | "refused" | "held";
  decision: WorkItemDecision;
  landing: ExpiryLanding | null;
  reason: ExpiryRefusalReason | null;
  sentence: string;
  /** The order's status as it was read when the arm was chosen, or null when the order is gone. */
  orderStatus: string | null;
  /** The refund reading that decided the refund arm, from the order's record. */
  refundKind: string | null;
};

const readOrder = (client: Pick<PrismaClient, "orders">, orderId: string) =>
  client.orders.findUnique({ where: { id: orderId }, include: { items: true } });

const result = (
  partial: Pick<ExpiryDecisionResult, "arm" | "decision" | "sentence"> &
    Partial<Pick<ExpiryDecisionResult, "landing" | "reason">>,
  order: ExpiryOrderFacts | null | undefined,
): ExpiryDecisionResult => ({
  landing: partial.landing ?? null,
  reason: partial.reason ?? null,
  orderStatus: order ? String(order.status ?? "") : null,
  refundKind: order ? refundKindOf(order) : null,
  ...partial,
});

const fromPlan = (
  plan: ExpiryDecisionPlan,
  decision: WorkItemDecision,
  order: ExpiryOrderFacts,
): ExpiryDecisionResult => {
  if (plan.arm === "refused") {
    return result({ arm: "refused", decision, reason: plan.reason, sentence: plan.sentence }, order);
  }
  if (plan.arm === "held") {
    return result({ arm: "held", decision, sentence: plan.sentence }, order);
  }
  return result({ arm: plan.arm, decision, landing: plan.landing, sentence: plan.sentence }, order);
};

// A plan refused on a fresh read inside the transaction, after the plan on the first read let the
// decision through: if the reason is "order_moved" the order did move, so it is told as a move.
const fromFreshPlan = (
  plan: ExpiryDecisionPlan,
  decision: WorkItemDecision,
  fresh: ExpiryOrderFacts,
): ExpiryDecisionResult =>
  plan.arm === "refused" && plan.reason === "order_moved"
    ? result({ arm: "refused", decision, reason: "order_moved", sentence: ORDER_MOVED_SENTENCE(fresh) }, fresh)
    : fromPlan(plan, decision, fresh);

const refused = (
  reason: ExpiryRefusalReason,
  sentence: string,
  decision: WorkItemDecision,
  order: ExpiryOrderFacts | null | undefined,
): ExpiryDecisionResult => result({ arm: "refused", decision, reason, sentence }, order);

/**
 * Writes the decision on the row, and nothing else.
 *
 * The CAS is on `unset(decidedAt)`, which is the only thing that makes one of two people's decisions
 * the record: the second one matches nothing and is told the row moved, rather than overwriting the
 * first. The row is read first for the owner it may already carry - a decision names the person who
 * decided even when nobody took the row, and it must not overwrite the person who did.
 *
 * Returns null when the row was recorded, or the refusal to hand back.
 */
const recordRow = async (
  tx: Prisma.TransactionClient,
  input: ApplyExpiryDecisionInput,
): Promise<ExpiryDecisionResult | null> => {
  const row = await tx.reconciliation_work_items.findUnique({
    where: { queue_subjectId: { queue: ORDER_EXPIRY_QUEUE, subjectId: input.orderId } },
    select: { id: true, ownerId: true, decidedAt: true },
  });
  if (!row) return refused("row_missing", ROW_MISSING_SENTENCE, input.decision, null);
  if (row.decidedAt) return refused("row_already_decided", ROW_DECIDED_SENTENCE, input.decision, null);

  const decided = await tx.reconciliation_work_items.updateMany({
    where: { queue: ORDER_EXPIRY_QUEUE, subjectId: input.orderId, AND: [unset("decidedAt")] },
    data: {
      decidedAt: input.now,
      decidedBy: input.actorId,
      // The person type of the decidedByType convention (order-expiry-escalation.ts:175-184), so a
      // reader never has to guess whether an unset type means a person.
      decidedByType: "admin",
      decision: input.decision,
      decisionNote: input.note,
      ownerId: row.ownerId ?? input.actorId,
    },
  });
  if (decided.count === 0) {
    return refused("row_already_decided", ROW_DECIDED_SENTENCE, input.decision, null);
  }
  return null;
};

/**
 * The order write for a document landing, and its guard.
 *
 * `status` in the where is what stops a decision overwriting a status that moved under it, and the
 * stamp is what makes this the lock the webhook also respects: the webhook's completion claim
 * excludes stamped orders, and the sweep's escalation requires an unstamped one, so a write that
 * requires the stamp present cannot race either of them into a second landing.
 */
type OrderWrite =
  | { kind: "update"; where: Record<string, any>; data: Record<string, any> }
  | { kind: "cancel"; unitsAlreadyReturned: boolean; data: Record<string, any> }
  | null;

const orderWriteFor = (
  order: ExpiryOrderFacts,
  input: ApplyExpiryDecisionInput,
  landing: ExpiryLanding,
): OrderWrite => {
  const cleared = {
    needsReconciliationAt: null,
    reconciliationClearedAt: input.now,
    reconciliationClearedBy: input.actorId,
    reconciliationClearedReason: input.note.slice(0, 500),
  };
  const base: Record<string, any> = {
    id: String(order.id),
    status: String(order.status ?? ""),
    needsReconciliationAt: { not: null },
  };
  // Which shape of cancellation this is does not follow from the landing: both cancel landings reach
  // orders in either shape, because a stamped order can carry a refund on its record too. What decides
  // it is whether completion ever ran for this order. It has not for the statuses the stamp lives in
  // (reconciliation-statuses.ts) - those units are still held in the checkout's reservation and the
  // coupon use is still a claim - and it has for a Paid order, whose units completion committed and
  // whose coupon use it wrote as a redemption.
  const unitsStillHeld = stampedOrderStatuses().includes(String(order.status ?? ""));
  switch (landing) {
    // The two landings that touch no refund field do not ask for a refund write at all: composing its
    // clause here would put "the record holds nothing refunded" into the guard of a write that is not
    // about a refund, and a no-payment-taken cancel would then fail on an order that did refund.
    case "clear_stamp":
      return { kind: "update", where: base, data: { ...cleared } };
    // A cancellation is not a status write: it returns the units, gives the coupon use back and stops
    // the delivery. cancelOrderClaim is the route's own body, so the decision performs the same
    // cancellation rather than a smaller one beside it.
    case "cancel":
      return { kind: "cancel", unitsAlreadyReturned: unitsStillHeld, data: { ...cleared } };
    case "cancel_refunded":
    case "refund_recorded": {
      // The refund fields are the ones providerRefundWrite owns, so the rule "never write less than
      // the record already holds" is stated in one place. The refunded figure is the order's total,
      // read here - the request has no amount field at all.
      // No refund ids here, and that is the shape of this site rather than an omission: this is
      // a decision folded from the order row alone, and the provider reading that established
      // "the money is back" happened a step earlier in the sweep. A write with no ids records no
      // claim, so a failure cannot lower money it could not name - the reconciliation clear and
      // the sweep's own settle are the two sites that hold the reading and pass the ids.
      const refund = providerRefundWrite({
        recordedMinor: Number(order.refundedMinor ?? 0),
        refundedMinor: totalMinorOf(order.total),
        // Same reason as the reconciliation clear: the marker has to end at the figure
        // this write records, or a lower marker it already carried survives for good.
        currentSettledMinor: order.refundSettledMinor ?? null,
        statusBefore: order.refundStatus ?? null,
        // No refundIds at this site, so the failed-id guard has nothing to refuse - and the
        // writer's input type only demands the failed list from a caller that names ids.
      });
      if ("refused" in refund) return null;
      // The marker this write increments was read a step earlier, and the increment is what is left
      // between that reading and the figure the write records: a refund that settles in between
      // raises the column alone, and the increment would then land on the newer figure and claim
      // more settled than ever moved. Pinned to the figure the decision read, so the write is
      // refused instead of overstating. This arm only: the cancel arm reaches the row through
      // cancelOrderClaim, whose cancelRefundPriceArms already pins both refund figures.
      const markerPin = sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null);
      const where = refund.where ? { AND: [base, refund.where, markerPin] } : { AND: [base, markerPin] };
      const data = { ...cleared, ...refund.data };
      if (landing === "cancel_refunded") {
        // The note the cancel write would leave says the refund is with the provider and has not
        // settled. That is the route's sentence for a refund it is about to send; here the money is
        // already back, so the decision's own note is the record.
        return { kind: "cancel", unitsAlreadyReturned: unitsStillHeld, data: { ...data, refundNote: input.note.slice(0, 500) } };
      }
      return { kind: "update", where, data };
    }
    default:
      // The completion and the recorded arms never take this path. Returning null rather than
      // throwing keeps a state race a refusal on a money route instead of a 500.
      return null;
  }
};

// Thrown when the order CAS matches nothing inside the transaction that already wrote the row: the
// throw is what rolls the row write back, so a decision never leaves the row decided and the order
// untouched. Caught in applyExpiryDecision and turned into a refusal.
class OrderMovedDuringDecision extends Error {}

/**
 * The reservation could not be given back inside the decision's transaction.
 *
 * Thrown rather than returned: a refusal returned from inside the transaction body commits it, and
 * a committed decision whose units stayed held is the shape this release exists to avoid. The throw
 * rolls the row write, the order write and the release back together, and the caller turns it into
 * the same refusal the release used to answer with before the transaction.
 */
class ReservationStuckDuringDecision extends Error {}

/**
 * Gives a pending order's stock reservation back BEFORE the order leaves pending_payment.
 *
 * The order matters and the lifecycle job says why in its own words: marking the order gone first
 * took it out of the sweep's set before the units were back, a release that failed was logged and
 * never tried again, and the order was gone from the only query that looks for it. The units would be
 * unsellable permanently and no money figure anywhere shows it.
 *
 * A release that cannot finish refuses the decision: the order stays stamped, the row stays open, and
 * the next attempt retries the release.
 */
const releaseReservationBeforeCancel = async (
  order: ExpiryOrderFacts,
  tx?: Prisma.TransactionClient,
): Promise<{ ok: true } | { ok: false; sentence: string }> => {
  const items = Array.isArray(order.items)
    ? order.items.map((item: any) => ({ productId: String(item.productId), quantity: Number(item.quantity ?? 0) }))
    : [];
  if (items.length === 0) return { ok: true };
  const released = await releaseReservation({
    sessionId: order.sessionId ?? null,
    items,
    reason: `order ${order.id} cancelled by an expiry decision`,
    // The decision's own transaction when there is one: the units and the decision to cancel them
    // commit together, so a hold that lands between the read and this release cannot find them
    // already returned - the case clause and the release are now the same transaction's.
    tx,
  });
  const stuck = Number((released as { stuck?: number } | undefined)?.stuck ?? 0);
  if (stuck > 0) return { ok: false, sentence: RESERVATION_STUCK_SENTENCE };
  return { ok: true };
};

/**
 * The transaction body for every landing that is not a completion: one fresh read, the arm re-chosen
 * against it, the order CAS and the row CAS in the same transaction.
 *
 * The read is inside the transaction because the recorded arm writes no order field, and the only
 * thing keeping that decision honest is that the state it was checked against is the state at the
 * moment the row is decided.
 */
/**
 * The seller's side of a refund this decision records.
 *
 * The two landings that put money back - `cancel_refunded` and `refund_recorded` - write the
 * refund on the order and, until now, told nobody who had earned it. The wallet kept the sale
 * earning and the platform carried the refund, and nothing transitioned the order afterwards to
 * trigger a sync, so the reversal was lost unless the repair sweep could re-derive it. It runs in
 * the decision's own transaction because the refund and the reversal are one fact, and the writer
 * derives the amount from the order's figures and keys it on the movement, so a retry writes
 * nothing twice.
 */
const syncRefundReversalIfRecorded = async (
  tx: Prisma.TransactionClient,
  orderId: string,
  landing: string | undefined,
): Promise<void> => {
  if (landing !== "cancel_refunded" && landing !== "refund_recorded") return;
  // Required here rather than imported at the top: the writer imports the Prisma client, and this
  // module is loaded by the queue's own plan spec with no DATABASE_URL. Same pattern as the clear's
  // processRefund require.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { syncSellerLedgerInTransaction } = require("./seller-ledger-write");
  await syncSellerLedgerInTransaction(orderId, tx, { refundEventId: "expiry-decision-refund" });
};

/**
 * The order-log side of the two landings that record a refund.
 *
 * `cancel_refunded` and `refund_recorded` move `orders.refundedMinor` to the order's total and, until
 * this, appended nothing - the column said the money was back and the log said nothing had settled.
 * The append joins this transaction, after the order's own CAS, so a rolled-back decision appends
 * nothing and a retry finds its own event by key rather than writing a second one.
 *
 * The amount is the increment the marker gained - not the column's shortfall, which on the row beside
 * this one is zero because the column already stands at the total. An order that already carried part
 * of its refund appends the rest, and the log's sum lands on the marker, which this same write takes
 * to the column. This site passes no refund ids by design -
 * the reading that established the money is back happened a step earlier in the sweep - so the key
 * falls back to the figures this write moved, which is why the double-drive case beside this file
 * exists: a second run with the same input must find its own event, not write another.
 */
const appendRefundSettledForLanding = async (
  tx: Prisma.TransactionClient,
  fresh: any,
  landing: string,
  data: any,
): Promise<void> => {
  if (landing !== "cancel_refunded" && landing !== "refund_recorded") return;
  await appendRefundSettledIn(tx, {
    orderId: String(fresh.id),
    markerBeforeMinor: Number(fresh.refundSettledMinor ?? 0),
    markerAfterMinor: data?.refundSettledMinor ?? fresh.refundSettledMinor ?? 0,
    // The order's total in minor units, the same idiom the case path uses: `fresh.total` is EGP, and
    // passing it here beside the clear's `refund.totalMinor` was a 100x disagreement between two call
    // sites on one money parameter. `full` is what the fold reads for `refunded` versus
    // `partly_refunded`, so the disagreement would have become a wrong money state.
    totalMinor: orderTotalMinor(fresh.total),
    refundIds: null,
  });
};

const decideInTransaction = async (
  tx: Prisma.TransactionClient,
  input: ApplyExpiryDecisionInput,
): Promise<ExpiryDecisionResult> => {
  const fresh = await readOrder(tx, input.orderId);
  if (!fresh || fresh.isDeleted) {
    return refused("order_missing", ORDER_MISSING_SENTENCE, input.decision, fresh);
  }
  const plan = planExpiryDecision(fresh, input.decision);
  if (plan.arm === "refused" || plan.arm === "held") {
    return fromFreshPlan(plan, input.decision, fresh);
  }

  // The row first, and the order second. If the row cannot be recorded nothing on the order has been
  // written yet, so the person is told the row was taken and their decision landed nowhere - which is
  // the truth. Writing the order first and then finding the row taken would leave the order moved and
  // the decision unrecorded, which is the half-landed shape this ordering exists to avoid.
  const conflict = await recordRow(tx, input);
  if (conflict) return conflict;
  if (plan.arm === "recorded") return fromPlan(plan, input.decision, fresh);

  const write = orderWriteFor(fresh, input, plan.landing);
  if (!write) {
    // A landing the plan chose and the writer does not know: refuse rather than write something the
    // plan never promised.
    return refused("order_moved", ORDER_MOVED_SENTENCE(fresh), input.decision, fresh);
  }

  if (write.kind === "cancel") {
    // The units go back inside this transaction, before the order leaves the status the release is
    // keyed on. It used to run before the transaction was opened, which left a window: a case hold
    // landing between that release and this claim found the units already returned and nothing left
    // to refuse. Here a hold that arrives first makes the claim fail, and a release that cannot
    // finish throws and takes the row and the order back with it.
    if (stampedOrderStatuses().includes(String(fresh.status ?? ""))) {
      const released = await releaseReservationBeforeCancel(fresh, tx);
      if (!released.ok) throw new ReservationStuckDuringDecision();
    }
    // No items: an order that never completed has its units held in a reservation, which the release
    // above has just put back. Handing the items here would restock them twice - the sellable count
    // would end above what it started at.
    const claimed = await cancelOrderClaim(tx, fresh, [], {
      extraGuard: [{ needsReconciliationAt: { not: null } }],
      extraData: write.data,
      unitsAlreadyReturned: write.unitsAlreadyReturned,
      asAdmin: true,
      operatorReason: input.note.slice(0, 500),
      // The fact belongs to the platform: an expiry decision is a sweep landing a
      // person's answer, not an operator clicking cancel.
      eventActor: "system",
      operatorId: input.actorId,
    });
    if (!claimed) throw new OrderMovedDuringDecision();
    await appendRefundSettledForLanding(tx, fresh, plan.landing, write.data);
    await syncRefundReversalIfRecorded(tx, fresh.id, plan.landing);
    return fromPlan(plan, input.decision, fresh);
  }

  const moved = await tx.orders.updateMany({ where: write.where, data: write.data });
  if (moved.count !== 1) throw new OrderMovedDuringDecision();
  await appendRefundSettledForLanding(tx, fresh, plan.landing, write.data);
  await syncRefundReversalIfRecorded(tx, fresh.id, plan.landing);
  return fromPlan(plan, input.decision, fresh);
};

/**
 * The completion landing's second half: the order has already been completed, so the row records
 * against the state completion left behind, and nothing on the order is written again.
 *
 * The target check is `recorded` for payment_taken - Paid with no stamp - re-planned from a read
 * inside this transaction. A retry in the window between the completion and this write lands here
 * too, which is what makes the retry idempotent instead of answering "the order moved".
 */
const recordCompletion = async (
  tx: Prisma.TransactionClient,
  input: ApplyExpiryDecisionInput,
): Promise<ExpiryDecisionResult> => {
  const fresh = await readOrder(tx, input.orderId);
  if (!fresh || fresh.isDeleted) {
    return refused("order_missing", ORDER_MISSING_SENTENCE, input.decision, fresh);
  }
  const plan = planExpiryDecision(fresh, input.decision);
  if (plan.arm !== "recorded") {
    // Something else moved the order between the completion and this write. The decision is not
    // recorded, because the state it was made about is gone.
    return plan.arm === "refused"
      ? fromFreshPlan(plan, input.decision, fresh)
      : refused("order_moved", COMPLETION_NOT_RECORDED_SENTENCE, input.decision, fresh);
  }
  const conflict = await recordRow(tx, input);
  if (conflict) return conflict;
  return result({ arm: "applied", decision: input.decision, landing: "complete", sentence: COMPLETE_SENTENCE }, fresh);
};

/**
 * Holds the row open. No order write at all, and `decidedAt` stays unset so the queue keeps showing
 * it: `still_unknown` is not a landing, it is the handoff, and a row that leaves the queue without a
 * decision would say a person answered a question nobody answered.
 *
 * A second hold overwrites the first; the sequence lives in the audit log rather than on the row.
 */
/** How far a hold pushes the row's due time out: another day from the look that held it. */
const HOLD_REDUE_MS = 24 * 60 * 60 * 1000;

/**
 * Holds the row open for another look, and pushes its due time a day out.
 *
 * The re-due is what stops a held row going overdue for ever. The overdue count is the queue's own
 * alarm, and a row nobody can settle yet would otherwise sit in it permanently and stop meaning
 * anything - the queue would read as failing when it is waiting. A hold therefore re-dues instead:
 * the row leaves the overdue count, stays visible in the held view with who looked and why, and the
 * number of times it has been held lives in the audit log, which records the arm of every decision.
 *
 * The time is computed from the decision's clock, never from the row's old dueAt, so a row held
 * twice a week apart re-dues a day from the second look rather than a day from the first: the wait
 * a person is choosing is "another day from now". It is written in the same updateMany as the hold,
 * under the same guard, so a row someone else decided in the window is not re-dated. `decidedAt`
 * and the decision stay unset - a hold is a look, not an answer - and `createdAt` keeps the row's
 * age.
 */
const holdRow = async (tx: Prisma.TransactionClient, input: ApplyExpiryDecisionInput): Promise<ExpiryDecisionResult> => {
  const held = await tx.reconciliation_work_items.updateMany({
    where: { queue: ORDER_EXPIRY_QUEUE, subjectId: input.orderId, AND: [unset("decidedAt")] },
    data: {
      heldAt: input.now,
      heldBy: input.actorId,
      heldReason: input.note.slice(0, 500),
      dueAt: new Date(input.now.getTime() + HOLD_REDUE_MS),
    },
  });
  if (held.count === 0) {
    const row = await tx.reconciliation_work_items.findUnique({
      where: { queue_subjectId: { queue: ORDER_EXPIRY_QUEUE, subjectId: input.orderId } },
      select: { id: true },
    });
    return row
      ? refused("row_already_decided", ROW_DECIDED_SENTENCE, input.decision, null)
      : refused("row_missing", ROW_MISSING_SENTENCE, input.decision, null);
  }
  return result({ arm: "held", decision: input.decision, sentence: HOLD_SENTENCE }, null);
};

/**
 * Applies a decision to the order it is about, and records it on the row.
 *
 * The order is read once to choose the path, and every write re-checks what it read: the document
 * landings through the status-and-stamp CAS, the recorded arm through a fresh read inside the
 * transaction that also decides the row. A completion is the one landing that cannot share a
 * transaction with the row write, so it runs first and the row records against its result.
 */
export const applyExpiryDecision = async (
  deps: ExpiryDecisionDeps,
  input: ApplyExpiryDecisionInput,
): Promise<ExpiryDecisionResult> => {
  // The order is read with the clause every unattended closer carries (case-rules:
  // `noCaseHoldsTheMoney`), in the AND list so it cannot collide with a filter the read already has.
  // Without it this path cancelled an order and released its stock while a case on that order held
  // the money: a buyer could ask on an unpaid or abandoned order, open a case after the 48 hours, and
  // the expiry applier would still cancel underneath it. It is the one closer in the tree that could
  // close an order a case owned.
  const order = await deps.prisma.orders.findFirst({
    where: { id: input.orderId, AND: noCaseHoldsTheMoney().AND },
    include: { items: true },
  });
  if (!order) {
    // A row the clause filtered out is named as held, not missing: "this order is not there" would
    // tell an operator the order had vanished when a case is simply holding it, and the sentence
    // below is the one the cancel route prints for the same fact.
    const seen = await readOrder(deps.prisma, input.orderId);
    const held = seen && !seen.isDeleted ? caseHoldsTheMoney(seen) : null;
    if (held) return refused("case_holds_money", held, input.decision, seen);
    return refused("order_missing", ORDER_MISSING_SENTENCE, input.decision, seen);
  }
  if (order.isDeleted) {
    return refused("order_missing", ORDER_MISSING_SENTENCE, input.decision, order);
  }

  if (input.decision === "still_unknown") {
    return deps.prisma.$transaction((tx: Prisma.TransactionClient) => holdRow(tx, input));
  }

  const plan = planExpiryDecision(order, input.decision);
  if (plan.arm === "refused") {
    return fromPlan(plan, input.decision, order);
  }
  if (plan.arm === "applied" && plan.landing === "complete") {
    // The completion's two documented refusals come back as codes on the result and are turned into
    // sentences below. Anything else it throws is a defect and travels uncaught on purpose: a decision
    // that swallowed an unexpected completion failure would record itself against an order nobody can
    // explain, so there is no catch here to give it a default.
    // Whether the money was actually taken is the provider's answer to give, and this is the one
    // landing that asserts a sale. The plan cannot ask it - the plan is pure and the queue renders
    // it, and a read cannot live where a render can reach - so it is asked here: after every
    // refusal the plan makes, and before the completion writes anything.
    //
    // The clear asks the same function the same question and these sentences are the clear's own,
    // so the two surfaces cannot drift. A refusal here writes nothing at all - no order field, no
    // row field, decidedAt unset and the stamp still on - which is what keeps the row workable
    // rather than merely answered: a decision is a queue row, not a one-shot request.
    //
    // The Paid-and-stamped order does not come through this branch (it lands as clear_stamp): its
    // status was written when the money was taken, and that landing only removes a stamp another
    // writer put there, so asking again would refuse a clear on a row whose sale already exists.
    const readCaptureState = deps.readCaptureState ?? captureStateAtProvider;
    const capture = await readCaptureState({
      id: order.id,
      paymentMethod: order.paymentMethod ?? null,
      paymentIntentId: order.paymentIntentId ?? null,
    });
    // Exhaustive for the same reason as the case decision's: what follows completes the order,
    // and a state nobody classified must not reach it by falling off the end of a chain.
    switch (capture) {
      case "not-captured":
        return refused("payment_not_captured", PAYMENT_NOT_CAPTURED_SENTENCE, input.decision, order);
      case "no-intent":
        return refused("payment_no_intent", NO_PAYMENT_INTENT_SENTENCE, input.decision, order);
      case "unknown":
        return refused("capture_unknown", CAPTURE_UNKNOWN_SENTENCE, input.decision, order);
      case "not-supported":
        return refused("capture_unsupported", CAPTURE_UNSUPPORTED_SENTENCE, input.decision, order);
      // The money is there, or no provider holds it: the completion below is the right answer.
      case "captured":
      case "not-applicable":
        break;
      default: {
        const unhandled: never = capture;
        throw new Error(`unhandled capture state in an expiry decision: ${String(unhandled)}`);
      }
    }

    const completion: ExpiryCompletion = await deps.completeOrder(order, {
      now: input.now,
      actorId: input.actorId,
      note: input.note,
    });
    if (!completion.completed) {
      const reason = completion.refusal ?? "order_moved";
      const sentence =
        reason === "no_buyer"
          ? NO_BUYER_SENTENCE
          : reason === "stock_short"
            ? STOCK_SHORT_SENTENCE
            : reason === "coupon_refused"
              ? COUPON_REFUSED_SENTENCE
              : ORDER_MOVED_SINCE_READ_SENTENCE(order);
      return refused(reason, sentence, input.decision, order);
    }
    return deps.prisma.$transaction((tx: Prisma.TransactionClient) => recordCompletion(tx, input));
  }

  // A cancellation of an order that never completed returns its stock reservation, and it has to
  // happen before the order leaves pending_payment (see releaseReservationBeforeCancel). An order
  // completion already ran for has no reservation left - it was consumed into the sale - so asking
  // would count a hold that does not exist. Which of the two this is follows from the status the
  // order is in, not from the landing: both cancel landings reach orders of either shape.
  // A row someone else already decided is refused before the transaction is opened at all. It is a
  // courtesy read, not the guard: the row CAS inside the transaction is what decides, and the release
  // below runs inside that same transaction so it cannot move units for a decision that then loses.
  if (plan.arm === "applied" && (plan.landing === "cancel" || plan.landing === "cancel_refunded")) {
    const row = await deps.prisma.reconciliation_work_items.findUnique({
      where: { queue_subjectId: { queue: ORDER_EXPIRY_QUEUE, subjectId: input.orderId } },
      select: { decidedAt: true },
    });
    if (row?.decidedAt) {
      return refused("row_already_decided", ROW_DECIDED_SENTENCE, input.decision, order);
    }
  }

  try {
    return await deps.prisma.$transaction((tx: Prisma.TransactionClient) => decideInTransaction(tx, input));
  } catch (error) {
    // The order CAS missed after the row was written: the throw rolled the row back, so nothing is
    // recorded and the person is told the order moved rather than that their decision landed.
    if (error instanceof ReservationStuckDuringDecision) {
      return refused("reservation_stuck", RESERVATION_STUCK_SENTENCE, input.decision, order);
    }
    if (error instanceof OrderMovedDuringDecision) {
      return refused("order_moved", ORDER_MOVED_SINCE_READ_SENTENCE(order), input.decision, order);
    }
    throw error;
  }
};

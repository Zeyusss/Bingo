// What a buyer is told about a refund. The server records seven states, not the
// three this module used to list: an order carries "refunded", "pending",
// "manual", "manual_pending" and "disputed", and a case carries "failed" and
// "manual_settled" as well. Every one of them has a sentence, and the sentences
// live in @packages/utils/refund-copy so the page and the list cannot drift from
// each other. Each sentence is true of its state: "pending" means the payment
// provider has the refund and it has not settled, never that the money is back;
// "manual" says our team has been told, not that someone is working on it this
// minute; and "disputed" never promises a refund, because the bank is taking the
// money back.

import { isCashOnDelivery } from "@packages/utils/payment-method";
import {
  noRefundSentence,
  refundLabelFor,
  refundLineFor,
  type RefundState,
} from "@packages/utils/refund-copy";

export type RefundStatus = RefundState;

type OrderRefund = {
  status?: string | null;
  refundStatus?: string | null;
  paymentMethod?: string | null;
  /**
   * How the money went back, when the server can say. A hand payout is cash
   * handed over at a counter: no statement will show it, and the card sentence
   * ("5 to 10 business days") is a promise nobody can keep. Absent means the
   * card wording, which is what every row carried before this field existed.
   */
  refundMethod?: "card" | "cash" | null;
  /**
   * The case's automatic refund failed. The order can still read Paid with no
   * refund status at all in that case, so this is the only thing on the payload
   * that can carry the line - it is not a fourth refund status.
   */
  refundFailed?: boolean | null;
  /**
   * The decision the order's case reached, when it reached one. A case decided
   * with no refund writes nothing on the order, so this is the only thing on the
   * payload that can carry the answer.
   */
  caseDecision?: {
    outcome?: string | null;
    decidedAt?: string | null;
    /**
     * Why the decision came out the way it did, from NO_REFUND_REASONS. Optional:
     * no decision screen exists yet, so most rows carry none, and the sentence is
     * then read exactly as it was before the vocabulary existed.
     */
    reasonCode?: string | null;
  } | null;
};

/**
 * The refund state to show a buyer, or null when there is nothing to say.
 *
 * A cash on delivery order never gets a refund line. Nothing was paid online,
 * and the dispute cancel path still records refundStatus "manual" for one
 * because the cash sits with the seller, so without this guard a cash buyer
 * reads a refund line about money they never sent. Do not remove it as
 * redundant: it is the only thing standing between that row and the buyer.
 */
export const refundStatusOf = (order: OrderRefund): RefundStatus | null => {
  if (isCashOnDelivery(order.paymentMethod)) return null;
  // A case decided that no refund is owed, so nothing about a refund may be said
  // on this order - whatever the row still carries. The row's status is written by
  // other writers (the cancel path, the day-old sweep, charge.refunded) and a
  // decision does not clear it, so without this a buyer could read "a refund is on
  // its way" beside the decision that refused it. The decision wins, here, once,
  // for the page and the list together.
  if (caseRefusedRefund(order)) return null;
  const value = order.refundStatus;
  const known: readonly (string | null | undefined)[] = [
    "refunded",
    "pending",
    "manual",
    "manual_pending",
    "manual_settled",
    "failed",
    "disputed",
  ];
  if (!known.includes(value)) return null;
  // A refund can be recorded on an order that still reads Paid: a refund made
  // in the Stripe dashboard moves the money and only sets refundStatus, and the
  // buyer used to see "Paid" and a total they had already been given back. The
  // line belongs on the page whenever there is a refund to describe.
  return value as RefundStatus;
};

type CancelRefund =
  | {
      refunded?: boolean;
      pending?: boolean;
      /**
       * What the buyer is told, when the server had to say it separately from what
       * the money did. The cancel response sets it in the one case where the refund
       * landed but the order's record of it could not be written: the toast then
       * says the refund is being confirmed, and this keeps the refund line
       * underneath from saying the money is back (row 599).
       */
      buyerOutcome?: string | null;
    }
  | null
  | undefined;

const REFUND_STATUSES: readonly RefundStatus[] = ["refunded", "pending", "manual"];

/** The status a buyer-side outcome names, or null when it names none of them. */
const statusFromBuyerOutcome = (outcome: string | null | undefined): RefundStatus | null =>
  REFUND_STATUSES.includes(outcome as RefundStatus) ? (outcome as RefundStatus) : null;

/**
 * The order state right after a successful cancel. The cancel response carries
 * the refund outcome (`refund`), so the buyer sees the refund line the moment
 * they cancel, without a reload. A cash order carries no refund field, and its
 * refundStatus stays unset: nothing was paid online, so there is no refund.
 */
export const orderAfterCancel = <T extends OrderRefund>(order: T, refund: CancelRefund): T => {
  // The buyer's outcome wins when the response carries one: it is what the toast
  // says, and the two are read on the same screen. Everything else keeps reading
  // what the money did.
  const hasOutcome = refund?.buyerOutcome !== undefined && refund?.buyerOutcome !== null;
  const fromOutcome = hasOutcome ? statusFromBuyerOutcome(refund?.buyerOutcome) : null;
  return {
    ...order,
    status: "Cancelled",
    deliveryStatus: "Cancelled",
    refundStatus: refund
      ? hasOutcome
        ? fromOutcome
        : refund.refunded
          ? "refunded"
          : refund.pending
            ? "pending"
            : "manual"
      : (order.refundStatus ?? null),
  };
};

// Each line is a full sentence that stands on its own after the "Refund:" label.
// "pending" means the refund was not confirmed - the provider may not have it
// at all - so it must never read as money on its way. The reconciliation job
// retries and marks the refund "manual" after a day, which is why the line can
// promise the team takes over within a day (apps/order-service/src/jobs/order-lifecycle.job.ts).
export const refundLine = (status: RefundStatus, method?: "card" | "cash" | null): string =>
  refundLineFor(status, method);

/**
 * The line for a refund that failed at the provider while the order still reads
 * Paid, or null when there is no failure to report. The failure reaches the buyer
 * two ways: the order's `refundStatus` can be "failed", and a case's automatic
 * refund can fail while the order keeps no refund status at all, which is what
 * `refundFailed` carries. Both read the same sentence, from one place.
 */
export const refundFailedLine = (order: OrderRefund): string | null =>
  order.refundFailed === true
    ? refundLineFor("failed")
    : null;

/**
 * Whether a case on this order decided that no refund is owed.
 *
 * Read by refundStatusOf, so the precedence is decided in one place rather than
 * in each screen: a page and a list that answer this differently is exactly how a
 * buyer ends up with two stories about one order.
 */
export const caseRefusedRefund = (order: OrderRefund): boolean =>
  order.caseDecision?.outcome === "no_refund";

/**
 * What the buyer is told on the order page when their case decided no refund.
 *
 * The decision notification already says "Your case was reviewed and decided with
 * no refund. It is on your order page." - and until this line existed the page
 * said nothing at all, so the promise was false. The second sentence gives them a
 * way to raise anything else; the route it names is the app's own contact page,
 * because the product publishes no support address.
 */
export const caseRefusedLine = (order: OrderRefund): string | null =>
  // The sentence, and the reason's clause when the decision recorded one, come from
  // the shared copy module so the case page cannot describe the same decision in
  // other words. With no reason the sentence is byte-identical to the one this page
  // shipped before the vocabulary existed.
  caseRefusedRefund(order) ? noRefundSentence(order.caseDecision?.reasonCode) : null;

/** The same fact, short, for the order list. */
export const caseRefusedLabel = (order: OrderRefund): string | null =>
  caseRefusedRefund(order) ? "No refund" : null;

/** A short label, for the order list. */
export const refundLabel = (status: RefundStatus): string => refundLabelFor(status);

/**
 * The refund words for one order, or null when there is nothing true to say about
 * a refund on it.
 *
 * Every surface that lists an order prints these words, from here, because two of
 * them deciding for themselves is how a buyer came to read two stories about one
 * payment on one screen: the orders table printed "Refund issued" for an order the
 * profile card's recent-orders row showed as delivered with nothing said about the
 * money. The precedence is the module's own - a case's refusal first, then the
 * order's refund state, then a failed automatic refund, which the payload carries
 * as a flag rather than as a status.
 */
export const refundWordsFor = (order: OrderRefund): string | null => {
  // A case on this order decided that no refund is owed. That is the answer,
  // whatever the order's own status still says: the statuses are written by other
  // paths that know nothing about the decision, and the decision does not clear
  // them, so without this a list kept a refund label the decision refused.
  const refused = caseRefusedLabel(order);
  if (refused) return refused;
  const refund = refundStatusOf(order);
  if (refund) return refundLabel(refund);
  return order?.refundFailed === true ? refundLabel("failed") : null;
};

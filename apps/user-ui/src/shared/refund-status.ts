// What a buyer is told about a cancelled order's refund. The server records one
// of three states in `refundStatus`, and each gets one sentence that is true of
// that state: "pending" means the payment provider has the refund and it has not
// settled, never that the money is back, and "manual" says our team has been
// told, not that someone is working on it this minute.

import { isCashOnDelivery } from "@packages/utils/payment-method";

export type RefundStatus = "refunded" | "pending" | "manual";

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
  const value = order.refundStatus;
  const known = value === "refunded" || value === "pending" || value === "manual";
  if (!known) return null;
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
export const refundLine = (status: RefundStatus, method?: "card" | "cash" | null): string => {
  if (status === "refunded") {
    // Cash handed over has no payment method and no statement: the card sentence
    // here would have the buyer watching a statement for money already in hand.
    if (method === "cash") {
      return "It was handed back to you in cash, so there is nothing to wait for on a statement.";
    }
    return "It has been issued to your payment method. It can take 5 to 10 business days to appear on your statement, depending on your bank.";
  }
  if (status === "pending") {
    return "We are confirming this refund with the payment provider and will tell you as soon as it is confirmed. If we cannot confirm it within a day, our team will take over.";
  }
  return "It could not be refunded automatically. Our team has been told and will review it.";
};

/**
 * The line for a refund that failed at the provider while the order still reads
 * Paid, or null when there is no failure to report. Kept beside `refundLine`
 * rather than as a fourth `RefundStatus`: `refundStatusOf` maps an unknown status
 * to null, so a new status would render nothing at all.
 */
export const refundFailedLine = (order: OrderRefund): string | null =>
  order.refundFailed === true
    ? "The automatic refund did not go through. Our team has it and will settle it with you directly; nothing has come back on your payment method yet."
    : null;

/** A short label, for the order list. */
export const refundLabel = (status: RefundStatus): string => {
  if (status === "refunded") return "Refund issued";
  if (status === "pending") return "Refund pending";
  return "Refund needs review";
};

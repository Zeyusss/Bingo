// What a buyer is told about a cancelled order's refund. The server records one
// of three states in `refundStatus`, and each gets one sentence that is true of
// that state: "pending" means the payment provider has the refund and it has not
// settled, never that the money is back, and "manual" says our team has been
// told, not that someone is working on it this minute.

export type RefundStatus = "refunded" | "pending" | "manual";

type OrderRefund = {
  status?: string | null;
  refundStatus?: string | null;
  paymentMethod?: string | null;
};

// Same test the order service uses (apps/order-service/src/utils/payment-method.ts):
// the label is written by that service, but an older row can say "COD".
const CASH_ON_DELIVERY = /cash[\s_-]*on[\s_-]*delivery|\bcod\b/i;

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
  if (CASH_ON_DELIVERY.test(order.paymentMethod ?? "")) return null;
  const value = order.refundStatus;
  const known = value === "refunded" || value === "pending" || value === "manual";
  if (!known) return null;
  // A refund can be recorded on an order that still reads Paid: a refund made
  // in the Stripe dashboard moves the money and only sets refundStatus, and the
  // buyer used to see "Paid" and a total they had already been given back. The
  // line belongs on the page whenever there is a refund to describe.
  return value as RefundStatus;
};

type CancelRefund = { refunded?: boolean; pending?: boolean } | null | undefined;

/**
 * The order state right after a successful cancel. The cancel response carries
 * the refund outcome (`refund`), so the buyer sees the refund line the moment
 * they cancel, without a reload. A cash order carries no refund field, and its
 * refundStatus stays unset: nothing was paid online, so there is no refund.
 */
export const orderAfterCancel = <T extends OrderRefund>(order: T, refund: CancelRefund): T => ({
  ...order,
  status: "Cancelled",
  deliveryStatus: "Cancelled",
  refundStatus: refund?.refunded ? "refunded" : refund?.pending ? "pending" : refund ? "manual" : (order.refundStatus ?? null),
});

// Each line is a full sentence that stands on its own after the "Refund:" label.
// "pending" means the refund was not confirmed - the provider may not have it
// at all - so it must never read as money on its way. The reconciliation job
// retries and marks the refund "manual" after a day, which is why the line can
// promise the team takes over within a day (apps/order-service/src/jobs/order-lifecycle.job.ts).
export const refundLine = (status: RefundStatus): string => {
  if (status === "refunded") {
    return "It has been issued to your payment method. It can take 5 to 10 business days to appear on your statement, depending on your bank.";
  }
  if (status === "pending") {
    return "We are confirming this refund with the payment provider and will tell you as soon as it is confirmed. If we cannot confirm it within a day, our team will take over.";
  }
  return "It could not be refunded automatically. Our team has been told and will review it.";
};

/** A short label, for the order list. */
export const refundLabel = (status: RefundStatus): string => {
  if (status === "refunded") return "Refund issued";
  if (status === "pending") return "Refund pending";
  return "Refund needs review";
};

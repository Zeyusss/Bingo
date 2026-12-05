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
  if (order.status !== "Cancelled") return null;
  if (CASH_ON_DELIVERY.test(order.paymentMethod ?? "")) return null;
  const value = order.refundStatus;
  return value === "refunded" || value === "pending" || value === "manual" ? value : null;
};

/** One sentence, for the order page. */
export const refundLine = (status: RefundStatus): string => {
  if (status === "refunded") {
    return "sent back to your payment method. It can take a few days to appear on your statement.";
  }
  if (status === "pending") {
    return "the payment provider has it and it has not settled yet. We keep checking and will tell you when it clears.";
  }
  return "it could not be refunded automatically. Our team has been told and will take it from here.";
};

/** A short label, for the order list. */
export const refundLabel = (status: RefundStatus): string => {
  if (status === "refunded") return "Refunded";
  if (status === "pending") return "Refund pending";
  return "Refund being handled";
};

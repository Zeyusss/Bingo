// What a buyer is told about a cancelled order's refund.
//
// Row 538: this named three of the states an order can carry, and refundStatusOf
// returned null for the rest - so an order with a chargeback in flight, or a
// refund committed to a hand, showed the buyer no refund line at all. The order
// page renders the line only when there is a state (page.tsx:469), so the silence
// was total. This names those two states and nothing else; the states an order
// cannot carry yet are the follow-up patch's, described below.
//
// The set it accepts. Five of these are written on the order today; two are
// written on the case and reach the order only when the follow-up patch moves
// them there (a failed decision stamping the order, and a hand settlement writing
// manual_settled before the order moves to refunded). They are mapped here so
// that follow-up is a writer and not a second mapping - not because a buyer can
// see them yet. Where each is written:
//   refunded        the provider settled the refund (orders.ts, the charge.refunded
//                   webhook and the cancel paths)
//   manual_settled  our team sent it and recorded a reference (case-decision.ts,
//                   settleManualRefund; today the order is moved to refunded in
//                   the same transaction, so this value is not on an order yet)
//   pending         the provider has it and has not settled (orders.ts)
//   manual          it could not be refunded automatically (orders.ts, the cancel
//                   path's refusal)
//   manual_pending  owed and committed to a hand, not sent yet (case-decision.ts,
//                   cases.ts)
//   failed          the automatic attempt failed; the money is still with us
//                   (case-decision.ts, on the case; the order keeps no record
//                   of the failure yet - the follow-up writes it there)
//   disputed        a chargeback is in flight, so the money is not ours to refund
//                   (orders.ts)
//
// A value outside that set still reads as "nothing to say" rather than being
// guessed at, and tests/unit/refund-status.spec.ts pins a line and a label for
// every state above. Nothing here proves the server writes only these; that is
// the server's own spec, in the patch that adds the two order-side writers.
//
// Every sentence is true of its own state and promises nothing it cannot keep:
// "pending" means the provider has the refund and it has not settled, never that
// the money is back, and "manual" says our team has been told, not that someone
// is working on it this minute.

import { isCashOnDelivery } from "@packages/utils/payment-method";

export type RefundStatus =
  | "refunded"
  | "manual_settled"
  | "pending"
  | "manual"
  | "manual_pending"
  | "failed"
  | "disputed";

/** The states this module can describe. Anything else is not shown to the buyer. */
export const REFUND_STATES: readonly RefundStatus[] = [
  "refunded",
  "manual_settled",
  "pending",
  "manual",
  "manual_pending",
  "failed",
  "disputed",
];

export const isRefundStatus = (value: unknown): value is RefundStatus =>
  typeof value === "string" && (REFUND_STATES as readonly string[]).includes(value);

type OrderRefund = {
  status?: string | null;
  refundStatus?: string | null;
  paymentMethod?: string | null;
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
  // A refund can be recorded on an order that still reads Paid: a refund made
  // in the Stripe dashboard moves the money and only sets refundStatus, and the
  // buyer used to see "Paid" and a total they had already been given back. The
  // line belongs on the page whenever there is a refund to describe.
  return isRefundStatus(order.refundStatus) ? order.refundStatus : null;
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
  if (status === "manual_settled") {
    // Sent by hand, not through the card: the arrival time is the channel's, and
    // this page does not know which channel was used, so it promises no number.
    return "It was sent to you by our team rather than through your card. How long it takes to reach you depends on how you were paid.";
  }
  if (status === "pending") {
    return "We are confirming this refund with the payment provider and will tell you as soon as it is confirmed. If we cannot confirm it within a day, our team will take over.";
  }
  if (status === "manual") {
    return "It could not be refunded automatically. Our team has been told and will review it.";
  }
  if (status === "manual_pending") {
    // Owed and committed to a hand, not sent yet - so it must not read like the
    // manual_settled line above. All the state guarantees is a row in the admin
    // queue that nothing notifies anyone about, so it says "waiting", not
    // "being sent".
    return "This refund is waiting for our team to send it rather than going through your card.";
  }
  if (status === "failed") {
    // True of the state and nothing more: the attempt failed and the money is
    // still with us. No date, and no claim that someone has already been told.
    // "still needs" rather than "has to": nothing on that path tells an admin, so
    // the line must not read as "someone is on it" and invite the buyer to wait.
    return "The automatic refund did not go through. This refund still needs to be sent by our team.";
  }
  if (status === "disputed") {
    return "Your bank is handling a dispute about this payment, so we cannot refund it separately while that is open.";
  }
  // Every state above is named. If RefundStatus grows, this stops compiling
  // rather than borrowing the dispute sentence for a state nobody described.
  const unhandled: never = status;
  return unhandled;
};

/** A short label, for the order list. */
export const refundLabel = (status: RefundStatus): string => {
  if (status === "refunded") return "Refund issued";
  if (status === "manual_settled") return "Refund sent";
  if (status === "pending") return "Refund pending";
  if (status === "manual_pending") return "Refund not sent yet";
  if (status === "manual") return "Refund needs review";
  if (status === "failed") return "Refund failed";
  if (status === "disputed") return "Disputed with your bank";
  // Same guard as refundLine: a new state must be named here, not inherit a
  // label that belongs to another state.
  const unhandled: never = status;
  return unhandled;
};

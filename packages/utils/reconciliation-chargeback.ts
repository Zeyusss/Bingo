// Whether a stamped order is one a lost chargeback closes.
//
// One definition, because two sides ask the same question: the admin route that
// writes the decision, and the queue screen that decides which control a row
// offers. Two copies of this is how the screen ends up offering an action the
// route refuses, which is the shape this whole queue exists to avoid.
//
// It is narrow on purpose. A lost chargeback means the bank has the money: there
// is nothing to complete and nothing to refund, so the row's only honest outcome
// is a record of what the bank took. Every other stamped order has a different way
// out - the clear action completes one whose units are back, and closes one whose
// money already went back in full - and this must never be the way around either.
import { unset } from "../libs/mongo/unset";
import { REFUND_DECIDED_STATES } from "./order-status";
import { isDisputeReconciliationReason } from "./reconciliation-reason";

export type LostChargebackCheck = { ok: true } | { ok: false; reason: string };

/** The refund state a chargeback itself writes, which is not a refund in progress. */
const DISPUTED = "disputed";

export const lostChargebackCloseable = (order: {
  status?: string | null;
  refundStatus?: string | null;
  refundedMinor?: number | null;
  reconciliationReason?: string | null;
}): LostChargebackCheck => {
  if (!isDisputeReconciliationReason(order.reconciliationReason)) {
    return {
      ok: false,
      reason:
        "This order's stamp was not written by a chargeback, so a lost chargeback is not what it is waiting for. Nothing was changed.",
    };
  }
  // Compared case-insensitively because the row is written by several paths, and
  // matched in the write by the value this read: an order that reads "paid" is a
  // paid order, and refusing it would put the row back in the queue it is trying
  // to leave.
  const status = String(order.status ?? "").trim();
  if (status.toLowerCase() !== "paid") {
    return {
      ok: false,
      reason: `This order is ${status || "in no status"}, not Paid, so a lost chargeback is not what it is waiting for: a stamped order still waiting for its payment is completed by the clear action. Nothing was changed.`,
    };
  }
  const refunded = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
  if (refunded > 0) {
    return {
      ok: false,
      reason:
        "A refund is already recorded on this order, so the money did not only go to the bank: closing it as a chargeback loss would hide a refund that really happened. Nothing was changed.",
    };
  }
  const refundStatus = String(order.refundStatus ?? "").trim();
  if (refundStatus && refundStatus !== DISPUTED && REFUND_DECIDED_STATES.includes(refundStatus)) {
    return {
      ok: false,
      reason: `This order's refund is in the refund path (${refundStatus}), so the money is owed back to the buyer as well as disputed: settle that first. Nothing was changed.`,
    };
  }
  return { ok: true };
};

/**
 * The where the dispute handler stamps a lost chargeback's orders with.
 *
 * Shared rather than written inline because the close has to be able to exclude it:
 * a redelivered `charge.dispute.closed` runs this write again, and the close leaves
 * `needsReconciliationAt` as an explicit null - which `unset()` matches, by design,
 * because on Mongo a field never written is absent rather than null. So the stamp
 * alone cannot tell a closed row from a never-stamped one: without the second arm a
 * closed order comes back to the queue with a fresh timestamp and the next close
 * answers 200 over the figure the bank's loss was already recorded at.
 *
 * `chargebackLostAt` is written only by the close, so its absence is the marker.
 */
export const chargebackLossStampWhere = (paymentIntentId: string) => ({
  paymentIntentId,
  // A soft-deleted order is stamped into a queue it can never appear in, because
  // the queue read filters it out.
  isDeleted: false,
  AND: [unset("needsReconciliationAt"), unset("chargebackLostAt")],
});

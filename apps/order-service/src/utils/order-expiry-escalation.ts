// The work item an order gets when the abandonment sweep cannot settle it.
//
// Row 1193. Two branches of the sweep deliberately leave an order alone: the provider says
// its payment is live (`succeeded`, `processing`, `requires_capture`), or the provider read
// threw. Neither may close the order - the first may already be paid, and the second may be
// paid and unreadable - but until now "leave it" meant "leave it forever": the order stayed
// pending_payment, the only trace was a warning line, and the sweep-attempt stamp existed to
// move it to the back of the page rather than to raise it.
//
// Not to be confused with reconciliation-queue.ts next door. That one is a redis list of
// *payments* that landed with nothing attached, re-read at Stripe and dropped when the money
// is back. This one is a database row per *order* the sweep could not settle, and it leaves
// only when a person records a decision. Two different questions, two different lifetimes,
// and the names say which is which.
import { unset } from "@packages/libs/mongo/unset";
import {
  PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
} from "@packages/utils/reconciliation-reason";

// Which queue the row belongs to. The table is shared - the refund queue's version is a
// later row that uses it rather than growing a second copy of the same columns - so every
// reader filters on this.
export const ORDER_EXPIRY_QUEUE = "order_expiry";

// Two codes, not one. A payment the provider says is live is a money question - a webhook
// that has not arrived - and a provider read that failed is a vendor question. A queue with
// one code for both sends the second to whoever owns the first.
export const PAYMENT_UNCONFIRMED_AT_EXPIRY = "payment_unconfirmed_at_expiry";
export const PROVIDER_UNREACHABLE_AT_EXPIRY = "provider_unreachable_at_expiry";

export const ORDER_EXPIRY_REASON_CODES = [
  PAYMENT_UNCONFIRMED_AT_EXPIRY,
  PROVIDER_UNREACHABLE_AT_EXPIRY,
] as const;

export type OrderExpiryReasonCode = (typeof ORDER_EXPIRY_REASON_CODES)[number];

const SENTENCE: Record<OrderExpiryReasonCode, string> = {
  [PAYMENT_UNCONFIRMED_AT_EXPIRY]: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  [PROVIDER_UNREACHABLE_AT_EXPIRY]: PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
};

// The sentence the order carries. One map, so the queue's code and the order's stamp cannot
// drift into saying different things about the same row.
export const orderExpiryReasonSentence = (code: OrderExpiryReasonCode): string => SENTENCE[code];

export type EscalateUnsettledOrderInput = {
  orderId: string;
  reasonCode: OrderExpiryReasonCode;
  now?: Date;
};

export type EscalationDeps = {
  prisma: any;
  logger: { warning: (message: string) => void };
};

/**
 * Hands an order the sweep could not settle to the queue, and stamps it out of the sweep's
 * set. Returns whether a work item was written.
 *
 * Both writes happen in one transaction, and neither is written alone: a stamp without a work
 * item hides the order from every later sweep and leaves nobody holding it, and a work item
 * without a stamp leaves the sweep free to abandon an order a person is already working.
 *
 * The stamp is claimed on `pending_payment` and unstamped, so an order that moved between the
 * sweep's read and this write is not this branch's to hold; the transaction then writes no
 * work item either.
 *
 * A row that is already queued is left alone - one question, one row - and a row a person has
 * already decided is not reopened by a later sweep: the decision is the record, and asking the
 * same person again reads as a bug in the queue.
 *
 * Fails soft. A queue write that throws leaves the order exactly where it was - still
 * pending_payment, still selected by the next run - which is the state it was in before this
 * module existed, so the sweep is never worse off for the attempt.
 */
export const escalateUnsettledOrder = async (
  deps: EscalationDeps,
  input: EscalateUnsettledOrderInput,
): Promise<boolean> => {
  const now = input.now ?? new Date();
  try {
    return await deps.prisma.$transaction(async (tx: any) => {
      const existing = await tx.reconciliation_work_items.findUnique({
        where: { queue_subjectId: { queue: ORDER_EXPIRY_QUEUE, subjectId: input.orderId } },
        select: { id: true, decidedAt: true },
      });
      if (existing) return false;

      const stamped = await tx.orders.updateMany({
        where: { id: input.orderId, status: "pending_payment", AND: [unset("needsReconciliationAt")] },
        data: {
          needsReconciliationAt: now,
          // Row 1189 made the kind the thing readers decide on, with the sentence kept as
          // history and as the fallback for rows stamped before kinds existed. This writer
          // records both, in the same update, so no reader has to compare prose for a row
          // the sweep stamped. The code and the kind are the same string by construction.
          reconciliationKind: input.reasonCode,
          reconciliationReason: orderExpiryReasonSentence(input.reasonCode),
        },
      });
      if (stamped.count === 0) return false;

      await tx.reconciliation_work_items.create({
        data: {
          queue: ORDER_EXPIRY_QUEUE,
          subjectId: input.orderId,
          reasonCode: input.reasonCode,
          dueAt: now,
        },
      });
      return true;
    });
  } catch (error) {
    deps.logger.warning(
      `[order-lifecycle] Could not hand order ${input.orderId} to the reconciliation queue (${input.reasonCode}); it stays in the sweep and the next run tries again: ${error}`,
    );
    return false;
  }
};

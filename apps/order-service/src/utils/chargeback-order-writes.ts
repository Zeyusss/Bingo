// What a decided dispute does to the orders of its payment, in one place.
//
// These four statements were the body of the Stripe dispute handler's closed arm, and
// they are here because a second caller needs exactly them. The decision is committed to
// the dispute row before the orders are touched (claimDisputeDecision, controllers/order/
// orders.ts), so a throw in between is caught and put on the reconciliation queue - but a
// hard crash in that window runs no catch: SIGKILL, an OOM, a deploy. No queue entry is
// written, and if the provider's retry never comes, the row is left decided with untouched
// orders and nothing in the queue naming it. The sweep in utils/chargeback-writes-sweep.ts
// re-runs these writes for a row the marker says is still waiting, so the repair cannot be
// a second implementation of the same decision: it is this function, called with what the
// row records.
//
// The order of the writes is the handler's, unchanged, and it is load-bearing. The stamp
// comes first because it is what the reconciliation queue, the claim filters, the settle
// job and the hand-payout guard read; the refund state next, and only where the order has
// no refund state worth keeping; the wallet sync last, because it is planned from the
// columns the two writes above just set.
import { chargebackLossStampWhere, chargebackWinClearData, chargebackWinClearWhere } from "@packages/utils/reconciliation-chargeback";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { syncSellerLedgerQuietly } from "./seller-ledger-write";

const logger = createLogger("order-service");

/** The orders of one payment, as the handler reads them and as the sweep re-reads them. */
export type ChargebackWriteOrder = {
  id: string;
  total?: number | null;
  refundStatus?: string | null;
  shop?: { sellerId?: string | null } | null;
};

export type ClosedDisputeWritesInput = {
  intentId: string;
  /** The provider's dispute, of which only the id is used: it scopes every write below. */
  dispute: { id: string };
  /** True when the bank gave the money back: the win arm clears, the lost arm stamps. */
  won: boolean;
  now: Date;
  disputedOrders: ChargebackWriteOrder[];
};

export type ClosedDisputeWritesResult = {
  /** Orders whose refund state this write set to "disputed". The notices are counted from it. */
  blocked: number;
  /** The orders the wallet sync ran for, and whose seller, so the notice can read them back. */
  synced: Array<{ id: string; sellerId: string | null }>;
};

/**
 * The decision, applied to the orders of its payment.
 *
 * Both callers pass the orders they read: the handler its own read of the payment, the
 * sweep a fresh one, because a sweep that ran on the handler's read would be applying a
 * decision to a picture of the orders taken before the crash.
 */
export const applyClosedDisputeWrites = async (
  input: ClosedDisputeWritesInput
): Promise<ClosedDisputeWritesResult> => {
  const { intentId, dispute, won, now, disputedOrders } = input;

  // The reconciliation stamp goes on every order of the payment, whatever
  // refund state it carries, and it carries the reason it was written for.
  // That reason is what tells a won dispute which stamps are its to take off.
  // A stamp is what the reconciliation queue reads (order-list-filters.ts:59)
  // and what the claim filters refuse to complete (order-claim-filters.ts:32),
  // and the refund settle job skips a stamped order (order-lifecycle.job.ts:942),
  // so an order whose refund was already queued stops being paid while the
  // bank is pulling the money back. That was the hole: the write below skips a
  // queued refund, so nothing marked such an order and the settle job paid it.
  await prisma.orders.updateMany({
    where: won
      ? // Scoped to the dispute this event is about (row 1434). By reason alone,
        // whatever the order's refund state. Narrowing
        // this to a queued refund left a paid order - stamped, with no
        // refund to resume - holding a stamp nothing would ever clear,
        // which is a row a person can see and cannot close. An order
        // stamped for another reason keeps its stamp and the person it is
        // waiting for: one stamped paid-without-stock when its stock was
        // released is abandoned, unstamped and unrefunded the moment this
        // clears, and the intent sweep then pays a full refund the dispute
        // system has just decided the buyer was not owed.
        // Row 1189: the stamp is matched by the kind the dispute handler
        // writes, with the sentence as the fallback for rows stamped before
        // the kind existed. Row 1434: and by the dispute it belongs to, so a
        // win on one dispute cannot take the stamp, and with it the loss a
        // person recorded, off an order whose money the bank kept on another.
        chargebackWinClearWhere(intentId, dispute.id)
      : // The stamp is the queue's only age signal - it sorts oldest first and
        // drives the dark row - so re-stamping a row that already waits would
        // move its timestamp to now and a row three days old would read "0 m"
        // exactly when a person needs it first. The unset() arm leaves an
        // existing stamp, and its reason, where it is. The second arm is the
        // close's marker: a lost chargeback already recorded keeps its figure
        // instead of being re-stamped and closed again over it.
        chargebackLossStampWhere(intentId, dispute.id),
    data: {
      // A win clears the loss the close recorded, not only the stamp: the marker means
      // "the loss currently recorded for this payment", and leaving it behind would keep
      // a later chargeback on the same payment out of the queue for good. The history of
      // the earlier loss is the audit row the close wrote.
      ...(won
        ? chargebackWinClearData()
        : {
            needsReconciliationAt: now,
            reconciliationReason: DISPUTE_RECONCILIATION_REASON,
            reconciliationKind: "dispute",
            // The stamp can land on a row that already carries a loss from an earlier
            // dispute on the same payment: the second arm of the where matches exactly
            // that row, a loss recorded and not this dispute's. Stamping alone would
            // leave the earlier figure in place while the marker named this dispute, and
            // the figure is what the hand-payout guard reads. Clear both columns with
            // the marker, the way a win does, so the row says what is true: no loss is
            // recorded on this payment, and this dispute is the one being stamped.
            chargebackLostAt: null,
            chargebackLostMinor: null,
            // The loss record's identity, so the stamp can tell this dispute from
            // the next one on the same payment, and from its own re-delivery.
            chargebackDisputeId: dispute.id,
          }),
      updatedAt: now,
    },
  });

  // "disputed" is a refundStatus the shipping guard already refuses to
  // ship on, and it is the state the clear route reads its sentence from (the
  // REFUND_DECIDED_STATES list at reconciliation-money.ts:46). It is written
  // only where the order has no refund state to keep: overwriting a queued
  // refund with it would lose the refund a won dispute has to resume. A won
  // dispute hands the money back - this state cleared where it was written,
  // and the stamp above cleared by the reason it was written for.
  const changed = await prisma.orders.updateMany({
    where: won
      ? {
          paymentIntentId: intentId,
          refundStatus: "disputed",
          // Row 1434, the same scope as the stamp above and for the same reason:
          // clearing this on a win for another dispute would unblock shipping and
          // resume refunds on an order whose own dispute is still open.
          AND: [
            {
              OR: [
                { chargebackDisputeId: null },
                { chargebackDisputeId: { isSet: false } },
                { chargebackDisputeId: dispute.id },
              ],
            },
          ],
        }
      : {
          paymentIntentId: intentId,
          // An order already refunded on this payment keeps that state;
          // marking it "disputed" would overwrite the refund record. Nor may
          // a refund that is still owed be overwritten: a cancelled order
          // waiting to be refunded ("pending", or "manual" for the ones a
          // person settles) that turns disputed would lose the refund, and a
          // won dispute clears the flag, so the buyer is never paid back.
          // "manual_pending" is a case lane's own decision, and the case's
          // settle route writes where the state is still "manual_pending":
          // stamping it disputed here would leave that route recording
          // nothing.
          // The clause accepts null and absent too: Prisma on Mongo does not
          // match `not` against an absent refundStatus.
          AND: [{
            OR: [
              { refundStatus: { notIn: ["refunded", "pending", "manual", "manual_pending", "unverified"] } },
              { refundStatus: { isSet: false } },
            ],
          }],
        },
    data: { refundStatus: won ? null : "disputed", updatedAt: now },
  });

  // Only the orders this actually blocked: a refunded order, and one whose
  // refund is still owed, are skipped above.

  // The bank took the money, so the seller's wallet carries the loss now; a won
  // dispute hands it back, and the same sync writes the credit that reverses the
  // loss because the order is no longer "disputed". Every arm syncs: opening and
  // losing debit, winning credits, and a closed-without-a-win leaves the debit
  // standing, which is what a sync finds already written. The writer refuses on
  // its own when the order has no earning row, so an order disputed before
  // delivery is skipped by the rule and not by this loop.
  //
  // The orders this arm actually synced, and whose seller, so the notice can say what
  // each wallet holds rather than what the handler hoped it would hold (row 1455).
  const synced: Array<{ id: string; sellerId: string | null }> = [];
  for (const disputed of disputedOrders) {
    if (DISPUTE_SETTLED_OR_OWED_STATES.has(disputed.refundStatus ?? "")) continue;
    // The writer bounds one order's chargeback debits with a conditional write on a
    // single counter document, so a second delivery for another dispute on the same
    // order cannot debit the same earning twice: it is refused and recorded instead
    // (rows 1434, 1437).
    await syncSellerLedgerQuietly(disputed.id, logger);
    synced.push({ id: disputed.id, sellerId: disputed.shop?.sellerId ?? null });
  }

  return { blocked: changed?.count ?? 0, synced };
};

/**
 * The filter that selects a decision whose order writes have not landed.
 *
 * `isSet` and `equals` are both written because on Mongo this column is absent on every
 * row decided before it existed, and absent is not the fact this asks for: an absent
 * marker is a decision nobody can tell apart from a finished one, and a sweep that
 * treated it as pending would re-apply a decision to orders that already carry it. What
 * is measured, on a real mongod through this client: `{ ordersWrittenAt: null }` matches
 * an explicit null and not an absent field, `{ isSet: false }` matches absent only, and
 * `{ isSet: true, equals: null }` matches the explicit null alone. The pair is stated
 * here rather than spelled inline at the three places that ask it.
 */
/**
 * The refund states a closed decision neither overwrites nor plans a wallet sync from: the
 * money is already the buyer's, or a refund is owed and the settle sweep is asking the
 * provider about it. `unverified` is the last of those - a committed refund whose answer
 * has not been read - and it is in the list for the same reason as `pending`: overwriting
 * it loses the row the sweep is asking about, and the question is then never answered.
 *
 * Exported because the handler's own notice is counted from this population and the writes
 * skip it: two copies of the list would be two answers to one question, and the one that
 * went stale would be the copy nobody reads.
 */
export const DISPUTE_SETTLED_OR_OWED_STATES: ReadonlySet<string> = new Set([
  "refunded",
  "pending",
  "manual",
  "manual_pending",
  "unverified",
]);

export const disputeDecisionPendingWhere = () => ({
  ordersWrittenAt: { isSet: true, equals: null },
});

/** The same column, the other fact: decided before the marker existed. */
export const disputeDecisionAbsentWhere = () => ({
  ordersWrittenAt: { isSet: false },
});

/**
 * Mark the decision's order writes as landed, and say whether this call was the one.
 *
 * Conditional on the marker still being pending, because the caller that gets a count of
 * zero is the evidence that somebody else finished the same decision first - the handler's
 * own retry, or another sweep. Nothing here takes the marker off a row another writer
 * already completed: the timestamp then means the run that actually applied the writes.
 */
export const markDisputeOrdersWritten = async (input: {
  disputeId: string;
  orderIds: string[];
  now: Date;
}): Promise<{ marked: number }> => {
  const { disputeId, orderIds, now } = input;
  if (orderIds.length === 0) return { marked: 0 };
  const marked = await prisma.chargeback_disputes.updateMany({
    where: { disputeId, orderId: { in: orderIds }, AND: [disputeDecisionPendingWhere()] },
    data: { ordersWrittenAt: now },
  });
  return { marked: marked?.count ?? 0 };
};

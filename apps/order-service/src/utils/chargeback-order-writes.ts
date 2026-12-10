// What a dispute event writes onto the orders of its payment, and onto their sellers'
// wallets. One implementation, two callers.
//
// The callers are the webhook arm in controllers/order/orders.ts and the sweep in
// utils/chargeback-close-sweep.ts. The sweep exists because row 1523's claim commits the
// decision before these writes run: a process that dies in that window leaves a decided row
// over orders nothing touched, and Stripe's retry only heals it if the retry comes. Two
// copies of these writes would be two ideas of the same money, so there is one copy.
//
// Every write here is idempotent on its own terms, which is what lets the sweep re-run them
// over orders that may already carry some of them: the stamp's unset arm leaves an existing
// stamp and its reason where they are, the win's clear is scoped to the dispute it belongs to
// (row 1434), the refund state is written only where it is not one of the four states that
// must keep it, and the ledger's chargeback keys are per order and per dispute (rows 1434,
// 1437). The quiet sync is the exception to "idempotent write": it logs a failure and returns,
// and a missing credit is the ledger repair sweep's class, not this window's.
import {
  DISPUTE_RECONCILIATION_REASON,
} from "@packages/utils/reconciliation-reason";
import {
  chargebackWinClearData,
  chargebackWinClearWhere,
  chargebackLossStampWhere,
} from "@packages/utils/reconciliation-chargeback";
import { syncSellerLedgerQuietly } from "./seller-ledger-write";

/** The refund states a dispute must not overwrite, and whose orders are not synced. */
export const SETTLED_OR_OWED_REFUND_STATES = new Set([
  "refunded",
  "pending",
  "manual",
  "manual_pending",
]);

export type DisputeOrderRow = {
  id: string;
  refundStatus?: string | null;
  shop?: { sellerId?: string | null } | null;
};

export type DisputeOrderWritesInput = {
  db: any;
  intentId: string;
  disputeId: string;
  /** The state the dispute row carries, which is what the ledger's two loops read. */
  disputeState: string;
  /** Whether this event hands the money back. The caller decides, not this function. */
  won: boolean;
  now: Date;
  disputedOrders: DisputeOrderRow[];
  /**
   * Whether the dispute row itself is written here. True for a created event; false for a
   * closed one, whose row the claim wrote before these writes and which must not be put back
   * after them.
   */
  writeDisputeRow: boolean;
  providerAmountMinor: number | null;
  logger: any;
};

export type DisputeOrderWritesResult = {
  /** The orders this blocked from shipping: the refund-state write's own count. */
  blocked: number;
  /** The orders whose seller wallet was synced, and whose seller, for the notice. */
  synced: Array<{ id: string; sellerId: string | null }>;
};

export const writeDisputeToOrders = async (
  input: DisputeOrderWritesInput,
): Promise<DisputeOrderWritesResult> => {
  const {
    db,
    intentId,
    disputeId,
    disputeState,
    won,
    now,
    disputedOrders,
    writeDisputeRow,
    providerAmountMinor,
    logger,
  } = input;
  // The reconciliation stamp goes on every order of the payment, whatever
  // refund state it carries, and it carries the reason it was written for.
  // That reason is what tells a won dispute which stamps are its to take off.
  // A stamp is what the reconciliation queue reads (order-list-filters.ts:59)
  // and what the claim filters refuse to complete (order-claim-filters.ts:32),
  // and the refund settle job skips a stamped order (order-lifecycle.job.ts:942),
  // so an order whose refund was already queued stops being paid while the
  // bank is pulling the money back. That was the hole: the write below skips a
  // queued refund, so nothing marked such an order and the settle job paid it.
  await db.orders.updateMany({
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
        chargebackWinClearWhere(intentId, disputeId)
      : // The stamp is the queue's only age signal - it sorts oldest first and
        // drives the dark row - so re-stamping a row that already waits would
        // move its timestamp to now and a row three days old would read "0 m"
        // exactly when a person needs it first. The unset() arm leaves an
        // existing stamp, and its reason, where it is. The second arm is the
        // close's marker: a lost chargeback already recorded keeps its figure
        // instead of being re-stamped and closed again over it.
        chargebackLossStampWhere(intentId, disputeId),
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
            chargebackDisputeId: disputeId,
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
  const changed = await db.orders.updateMany({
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
                { chargebackDisputeId: disputeId },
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
              { refundStatus: { notIn: ["refunded", "pending", "manual", "manual_pending"] } },
              { refundStatus: { isSet: false } },
            ],
          }],
        },
    data: { refundStatus: won ? null : "disputed", updatedAt: now },
  });

  // The dispute itself, recorded per order before anything reads the money.
  //
  // Both chargeback arms of the seller ledger are planned from these rows, and a
  // dispute the record does not name is a dispute whose debit and credit cannot be
  // told apart from another one's on the same order (rows 1434, 1437). One row per
  // order because a payment can carry several, and each order carries its own share
  // of the loss.
  //
  // A created event only fills the amount in. A redelivery of it must not put a
  // dispute the bank has already decided back to "open": the debit would be planned
  // again, and the credit a win owes would never be written because the row would no
  // longer say the dispute was won.
  // The closed arm has written its rows already, in the claim above and before the order
  // writes that claim gates. Writing them again here would put the decision back after
  // the writes it was meant to decide, which is the shape this row is about.
  if (writeDisputeRow) {
    for (const disputed of disputedOrders) {
      await db.chargeback_disputes.upsert({
        where: { orderId_disputeId: { orderId: disputed.id, disputeId: disputeId } },
        create: {
          orderId: disputed.id,
          disputeId,
          paymentIntentId: intentId,
          state: disputeState,
          providerAmountMinor,
        },
        update: { providerAmountMinor },
      });
    }
  }

  // Only the orders this actually blocked: a refunded order, and one whose
  // refund is still owed, are skipped above.
  const settledOrOwed = SETTLED_OR_OWED_REFUND_STATES;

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
    if (settledOrOwed.has(disputed.refundStatus ?? "")) continue;
    // The writer bounds one order's chargeback debits with a conditional write on a
    // single counter document, so a second delivery for another dispute on the same
    // order cannot debit the same earning twice: it is refused and recorded instead
    // (rows 1434, 1437).
    await syncSellerLedgerQuietly(disputed.id, logger);
    synced.push({ id: disputed.id, sellerId: disputed.shop?.sellerId ?? null });
  }
  return { blocked: changed.count, synced };
};

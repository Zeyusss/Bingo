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
import { recordOrderEventIn } from "./order-events";
import { chargebackLossStampWhere, chargebackWinClearData, chargebackWinClearWhere } from "@packages/utils/reconciliation-chargeback";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { syncSellerLedgerInTransaction, syncSellerLedgerQuietly } from "./seller-ledger-write";
import type { Prisma } from "@prisma/client";

const logger = createLogger("order-service");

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

/** The orders of one payment, as the handler reads them and as the sweep re-reads them. */
/**
 * The refund states a dispute must not overwrite.
 *
 * An order already refunded on this payment keeps that state, and neither may a refund that is
 * still owed be overwritten: a cancelled order waiting to be refunded ("pending", or "manual"
 * for the ones a person settles) that turned disputed would lose the refund, and a won dispute
 * clears the flag, so the buyer is never paid back. "manual_pending" is a case lane's own
 * decision, and the case's settle route writes where the state is still "manual_pending".
 * The clause accepts null and absent too: Prisma on Mongo does not match `not` against an
 * absent refundStatus.
 *
 * The list is `DISPUTE_SETTLED_OR_OWED_STATES` above, spread rather than written out again.
 * The two are one fact asked two ways - which refunds a dispute may not overwrite, and which
 * ones a closed decision neither overwrites nor plans a wallet sync from - and a second copy
 * of the five words would be a second answer that can stop one word short. That is not
 * cosmetic: a state added to the set alone would leave a dispute free to overwrite a refund
 * state somebody had just decided was untouchable, and the diff would read as a one-line list
 * change. A case pins the two together, so an edit to either without the other fails rather
 * than passing as a tidy-up.
 *
 * One definition for both arms below - the open dispute's write and a decision's claim -
 * because a second copy is a copy that can stop one word short, and the row it overwrites is
 * the one the settle sweep is asking the provider about.
 */
const REFUND_STATE_A_DISPUTE_MUST_NOT_OVERWRITE = {
  OR: [
    { refundStatus: { notIn: [...DISPUTE_SETTLED_OR_OWED_STATES] } },
    { refundStatus: { isSet: false } },
  ],
};

export type ChargebackWriteOrder = {
  id: string;
  total?: number | null;
  refundStatus?: string | null;
  shop?: { sellerId?: string | null } | null;
};

export type ClosedDisputeWritesInput = {
  intentId: string;
  /**
   * The provider's dispute: the id scopes every write below, and the amount is the figure the
   * loss carries on the order's log. Nothing else is read, so nothing else is asked for.
   */
  dispute: { id: string; amount?: unknown };
  /**
   * What this call is applying, stated by the caller rather than read off the dispute again.
   *
   * "open" is the created event: a dispute that is only opening blocks the orders and
   * decides nothing. "won" and "lost" are the two decisions, and the closed-with-neither
   * outcome is "lost" - nothing says the money came back.
   *
   * It is one field and not a `won` boolean beside it because the two would be able to
   * disagree: a caller that passed `won: true, decision: "lost"` would clear the stamp on a
   * win arm while the log said the dispute was lost, and no reader could tell which of the
   * two the row meant. The mapping from the provider's status is the handler's, made once at
   * the call site that already reads it.
   */
  decision: "won" | "lost" | "open";
  now: Date;
  disputedOrders: ChargebackWriteOrder[];
};

export type ClosedDisputeWritesResult = {
  /** Orders whose refund state this write set to "disputed". The notices are counted from it. */
  blocked: number;
  /**
   * The orders whose refund state this write actually changed, by id.
   *
   * Row 1636. On a win this is the list of orders whose loss this dispute cleared - the only
   * orders a re-opened refund obligation may be re-opened for. A scan over "sessions with a
   * drained obligation" would reach sessions this dispute never touched, and re-opening one of
   * those would pay a refund on a loss that is still standing.
   */
  blockedOrderIds: string[];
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
  input: ClosedDisputeWritesInput,
  openingTx?: Prisma.TransactionClient,
): Promise<ClosedDisputeWritesResult> => {
  const { intentId, dispute, decision, now, disputedOrders } = input;
  const won = decision === "won";
  const tx = openingTx ?? prisma;

  // The reconciliation stamp goes on every order of the payment, whatever
  // refund state it carries, and it carries the reason it was written for.
  // That reason is what tells a won dispute which stamps are its to take off.
  // A stamp is what the reconciliation queue reads (order-list-filters.ts:59)
  // and what the claim filters refuse to complete (order-claim-filters.ts:32),
  // and the refund settle job skips a stamped order (order-lifecycle.job.ts:942),
  // so an order whose refund was already queued stops being paid while the
  // bank is pulling the money back. That was the hole: the write below skips a
  // queued refund, so nothing marked such an order and the settle job paid it.
  await tx.orders.updateMany({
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
  // An open dispute blocks; it does not decide, and this path keeps the shape it had: one
  // updateMany for the payment. There is no decision fact to keep in step with a claim here -
  // the fact is the `chargeback_opened` event the handler writes per order before it reaches
  // this function - and the write below only moves the column the shipping guard reads.
  let blockedCount = 0;
  // Row 1636: the ids behind `blocked`, kept so a caller can act on exactly those orders.
  const blockedOrderIds: string[] = [];
  if (decision === "open") {
    const changed = await tx.orders.updateMany({
      where: {
        paymentIntentId: intentId,
        AND: [REFUND_STATE_A_DISPUTE_MUST_NOT_OVERWRITE],
      },
      data: { refundStatus: "disputed", updatedAt: now },
    });
    blockedCount = changed?.count ?? 0;
  } else {
    // A decision is one claim per order, not one update for the payment.
    //
    // The invariant this shape buys, and the reason for it: for a decided event, the event is
    // written only where its claim matched, so this function can leave work undone but cannot
    // record work it did not do. The open arm above is not an exception to that: it records no
    // decision, so there is nothing to keep in step with a claim, and the event an open dispute
    // needs is the handler's own per-order write before it gets here.
    // A multi-row update followed by per-order appends would do the opposite for these arms -
    // an event for an order the update skipped is a log that says the dispute was lost over
    // a row that still says nothing about it, and nothing detects that, because the replay
    // check compares a snapshot to a fold and both would say lost.
    //
    // The atomicity property changes, deliberately: one updateMany for the whole payment
    // becomes one transaction per order, so a partial close is now possible where the old
    // shape was all-or-nothing. The new failure mode is visible rather than silent - the
    // `ordersWrittenAt` marker on the decision row stays pending until the writes finish,
    // and utils/chargeback-writes-sweep.ts re-runs exactly those rows. This is a behaviour
    // change in a money path, not a refactor, and it should be read as one.
    //
    // What a partial close costs its two callers: the webhook counts `blocked` for the
    // opened notice and the sweep counts `completed`/`alreadyMarked` for its run line, so a
    // half-applied decision changes those numbers and changes no response to the provider -
    // the webhook answers 200 either way, and the rows it did not reach keep their pending
    // marker for the next sweep.
    const blockedOrders: string[] = [];
    for (const disputed of disputedOrders) {
      const claimed = await recordOrderEventIn(
        prisma,
        {
          orderId: disputed.id,
          // A win hands the money back; `closed_other` is neither and it comes here as
          // "lost", because nothing says the money came back.
          kind: won ? "chargeback_won" : "chargeback_lost",
          actorType: "provider",
          // Keyed on the dispute, so a redelivered close finds its own row and moves nothing,
          // and one dispute on two orders of the same payment gets two events - the order is
          // part of the key, the dispute is what makes the fact the same fact.
          discriminator: `dispute:${dispute.id}`,
          data: {
            disputeId: dispute.id,
            amountMinor: Number.isFinite(Number(dispute.amount))
              ? Math.max(0, Math.round(Number(dispute.amount)))
              : null,
          },
        },
        {
          where: won
            ? {
                id: disputed.id,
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
                id: disputed.id,
                // The refund-vocabulary arm, unchanged from the write this replaces: the
                // words are the handler's, "unverified" included, and the settle sweep and
                // the wallet sync read them.
                AND: [REFUND_STATE_A_DISPUTE_MUST_NOT_OVERWRITE],
              },
          data: { refundStatus: won ? null : "disputed", updatedAt: now },
        },
      );
      if (claimed.count === 1) {
        blockedOrders.push(disputed.id);
        blockedOrderIds.push(disputed.id);
      }
    }
    blockedCount = blockedOrders.length;
  }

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
    if (openingTx) {
      const ledger = await syncSellerLedgerInTransaction(disputed.id, openingTx);
      if (ledger.dropped) throw new Error(ledger.dropped);
    } else {
      await syncSellerLedgerQuietly(disputed.id, logger);
    }
    synced.push({ id: disputed.id, sellerId: disputed.shop?.sellerId ?? null });
  }

  return { blocked: blockedCount, blockedOrderIds, synced };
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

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
import { disputeStampWhere, isDisputeReconciliation, reconciliationKindOf } from "./reconciliation-reason";
import { STAMPED_ORDER_STATUSES } from "./reconciliation-statuses";

export type LostChargebackCheck =
  | { ok: true }
  | {
      ok: false;
      reason: string;
      /**
       * True on the one refusal this function cannot answer by itself: the order says
       * a refund is in the refund path, and whether that money is still moving is at
       * the payment provider. The close asks; the queue offers the control instead of
       * a sentence that can never change.
       */
      needsProviderCheck?: boolean;
      /**
       * True on the one refusal that is not a dead end: the order's refund already went back and
       * the order carries the money the bank took as a figure nobody has written. The route records
       * it beside the refund - the loss named, the refund left exactly as it is - rather than
       * refusing a person out of the row.
       */
      besideRefund?: boolean;
    };

/**
 * Whether a person's reduction can move this row's money at all.
 *
 * The reduction writes the queued figure and stops; the sweep pays what it finds. That is true of a
 * `pending` refund and of a `manual` one, which is the same shape a day later. It is NOT true of a
 * `manual_pending` refund, where a case prices the hand refund from its own decision amount and the
 * order-level settle route refuses the row outright - reducing the order's cap there moves what the
 * close releases and leaves the decision amount recorded as refunded money that never went back. And
 * it is not true of `unverified` or `disputed`, which reach neither arm.
 *
 * One predicate, used by the route that refuses and the panel that offers, so the two surfaces cannot
 * disagree about the same state.
 */
export const refundReducibleByOperator = (order: { refundStatus?: string | null }): boolean => {
  const status = String(order.refundStatus ?? "").trim().toLowerCase();
  return status === "pending" || status === "manual";
};

export const lostChargebackCloseable = (order: {
  status?: string | null;
  refundStatus?: string | null;
  refundedMinor?: number | null;
  reconciliationReason?: string | null;
  reconciliationKind?: string | null;
  needsReconciliationAt?: Date | string | null;
  /**
   * The dispute this order's loss is about. Read on the settled-refund arm: the figure written
   * beside a refund is the provider's own for that dispute, apportioned to this order and capped at
   * what it earned, so a row naming none has no stated figure to record.
   */
  chargebackDisputeId?: string | null;
  /** Whether a loss figure is already on the order, which is what makes this arm the ordinary one. */
  chargebackLostMinor?: number | null;
  chargebackLostAt?: Date | string | null;
  chargebackLossIds?: string[] | null;
  /**
   * The payment behind the dispute. Read on the one path where the status cannot answer for the
   * money: a row whose order was cancelled, abandoned or never marked Paid, whose payment the bank
   * still took money back on.
   */
  paymentIntentId?: string | null;
}): LostChargebackCheck => {
  if (!isDisputeReconciliation(order)) {
    // The kind outlives the clear, so a row that WAS a dispute and has been closed answers false
    // here. It gets its own sentence: "not written by a chargeback" is false about that row, and a
    // person reading it would go looking for a different one.
    //
    // The sentence claims one thing, because one thing is true of every cleared dispute row: nothing
    // is waiting on it. Two things that are true of SOME of them were measured and are not in it.
    // - Who cleared it. The reconciliation close is a person's action, but a won chargeback is
    //   cleared by `chargebackWinClearData` on the provider's own event with nobody involved, and
    //   that write leaves the kind where it was. So the sentence says the stamp was cleared and not
    //   by whom.
    // - That a loss is already on the row. Only one of the three clears on that route writes a loss
    //   (`reconciliation.ts`, the lost-chargeback close, which clears and records in the same
    //   update). The other two - cancel-without-completion and complete - clear the stamp and write
    //   no loss, and neither pins the kind in its where, so a dispute-kind row can reach either. A
    //   refusal that said a loss was already recorded would then stop a person recording a real one,
    //   which is a money consequence rather than a wording one. So the refusal makes no claim about a
    //   prior loss at all.
    return {
      ok: false,
      reason:
        reconciliationKindOf(order) === "dispute"
          ? "This order is no longer waiting on a reconciliation: the stamp was cleared, so there is no lost chargeback for this to close. Nothing was changed."
          : "This order's stamp was not written by a chargeback, so a lost chargeback is not what it is waiting for. Nothing was changed.",
    };
  }
  // Compared case-insensitively because the row is written by several paths, and
  // matched in the write by the value this read: an order that reads "paid" is a
  // paid order, and refusing it would put the row back in the queue it is trying
  // to leave.
  const status = String(order.status ?? "").trim();
  // What this arm asks is a question about money, not about fulfilment: did a payment go through and
  // did the bank take some of it back. The status is a poor proxy for that and it was the wrong one
  // on the row this was found on - a cancelled order whose payment the bank took back, which is a
  // row no screen could clear, so the stamp stayed for good and the queue could never shrink by it.
  //
  // Two facts answer the money question, and neither is the status:
  // - the stamp is a dispute's. `isDisputeReconciliation` has already answered that above, and the
  //   dispute handler writes it only on a payment the provider disputed, which is a charge that
  //   went through. That is the proof money moved.
  // - the row names the payment. A stamped row with no payment intent is not a chargeback on
  //   anything, and a loss recorded on it would be a figure with no money behind it.
  //
  // Where the clear action takes the row, the clear is still the way out and this is still refused:
  // the close must never be the way around the completion, on any status the completion accepts.
  // What is left is a row whose money the bank took and which nothing else can take: the close is
  // the only route that records the loss, and refusing it left the row with no exit at all.
  const paymentBehindStamp = String(order.paymentIntentId ?? "").trim().length > 0;
  if (status.toLowerCase() !== "paid" && clearActionCompletes(order)) {
    return {
      ok: false,
      reason: `This order is ${status || "in no status"}, not Paid, so a lost chargeback is not what it is waiting for: the clear action completes it, and it records what the payment provider shows rather than a loss. Nothing was changed.`,
    };
  }
  if (status.toLowerCase() !== "paid" && !paymentBehindStamp) {
    return {
      ok: false,
      reason: `This order is ${status || "in no status"} and names no payment, so there is no chargeback money for this to record: a loss is what the bank took out of a payment, and nothing on this row shows one. Nothing was changed.`,
    };
  }
  // A recorded refund is only money that moved when the status says so. A case
  // decision writes its amount on the order as a reservation before anything is
  // paid, and that figure sits in the same field: reading it as a refund that
  // happened refused this close on exactly the row it exists for, so the loss was
  // never recorded, the case lane's lost arm could never fire, and the case sat at
  // manual_pending with the reservation on the order for good. The reservation is
  // released by that arm once the loss is on the order.
  const refunded = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
  const refundStatus = String(order.refundStatus ?? "").trim();
  if (refunded > 0 && refundStatus === "refunded") {
    // The shape is a state, not a status word: a stamp, a dispute named on the order, and no figure
    // written for it. The status says how the refund was paid; the figure is what says whether the
    // loss has been recorded, and on a refunded order nothing writes it - the dispute handler skips a
    // refunded order's wallet sync, so the roll-up finds no debit for the id it named and leaves the
    // column alone by its own rule. That is the row this arm exists for.
    if (chargebackLossRecorded(order)) {
      return {
        ok: false,
        reason:
          "A refund is already recorded on this order and so is the bank's loss, so there is nothing here to write: closing it again would re-record a figure that is already on the row and put a refund that really happened back through the close. Nothing was changed.",
      };
    }
    if (String(order.chargebackDisputeId ?? "").trim().length === 0) {
      return {
        ok: false,
        reason:
          "This order's refund already went back, and its stamp names no dispute, so there is no provider figure to record beside the refund: a loss written without one would be a number this order made up. Nothing was changed.",
      };
    }
    return {
      ok: false,
      besideRefund: true,
      reason:
        "This order's refund already went back and the bank's loss on it is not recorded. The close writes the loss beside the refund - the figure the provider states for this dispute, apportioned to this order and never more than it earned - and leaves the refund, the refunded figure and the settled marker exactly as they are. Nothing is sent from here.",
    };
  }
  // "manual" is not a reservation. The sweep flips an unconfirmed pending refund to
  // "manual" after a day without asking the provider again (orders.ts:4226), so a
  // manual row can be exactly the refund the earlier read could not see: the status
  // write was lost, the money moved anyway, and closing this as a loss would leave
  // the buyer holding the provider's refund and the bank's reversal while the order
  // reads as less refunded than the money that actually moved.
  //
  // So this arm asks the provider, exactly as the pending arm below does, instead of
  // refusing. Refusing sent the row to a person with a sentence that could never
  // change: "manual" is not a fact anyone can settle by looking at the order, and the
  // one action that settles it - reading the refund at the provider - is the one the
  // close can take itself. Nothing live records the loss and cancels the queued
  // refund; a refund in flight, one the provider already refunded, or a provider that
  // cannot be read writes nothing, and the refusal says which of the three it was.
  if (refundStatus === "manual") {
    return {
      ok: false,
      needsProviderCheck: true,
      reason:
        "This order's refund is marked manual, and that status is also what the sweep writes over a pending refund it could not confirm: the row may be a refund whose status was lost rather than a reservation. Recording the loss asks the provider: nothing live records the loss and cancels the queued refund, while a refund in flight, one the provider already refunded, or a provider that cannot be read writes nothing, and the refusal says which of the three it was.",
    };
  }
  // "manual_pending" is the cash decision's own status and the provider is never asked
  // for it, so it is a reservation and the arm that closes the case releases it. What
  // still refuses is money the provider is moving right now.
  // "pending" is the one answer this function cannot give on its own. The order says
  // a refund is in the refund path; whether that money is still moving is at the
  // provider, and the two answers need opposite things. Live, and closing this as a
  // loss would record a loss over a refund the buyer may still receive. Nothing live,
  // and the refund is not owed at all - the bank already returned the buyer's money -
  // so refusing leaves the row in the queue for good behind a sentence nobody can act
  // on. So the row is marked rather than refused: the close asks the provider (row
  // 1102, #1083) and answers with what it finds, and the queue offers the control so
  // a person can reach that answer.
  if (refundStatus === "pending") {
    return {
      ok: false,
      needsProviderCheck: true,
      reason:
        "This order's refund is in the refund path (pending), and whether it is still live is at the payment provider rather than on this order. Recording the loss asks the provider: nothing live records the loss and cancels the queued refund, while a refund in flight, one the provider already refunded, or a provider that cannot be read writes nothing, and the refusal says which of the three it was.",
    };
  }
  return { ok: true };
};

/**
 * Whether a chargeback stands between an order and a hand payout.
 *
 * Two routes record a hand payout - the case route (settleManualRefund) and the
 * refund queue's route (settleManualOrderRefund) - and neither can tell from
 * `refundStatus` alone that the bank has the money. The dispute handler keeps a
 * queued refund's status ("pending", "manual", "manual_pending") instead of
 * overwriting it with "disputed", on purpose: a won dispute has to resume that
 * refund, and overwriting it would lose it. So an order can sit in the refund
 * queue, asking a person to send money, at the same time as its payment is
 * disputed - and once the bank takes the payment back, paying it by hand pays the
 * buyer twice while the seller's wallet carries the refund once.
 *
 * Two facts stop it, and they read differently to the person holding the queue:
 * a loss already recorded on the order (the bank took the money), and a dispute
 * still open (the bank may take it, and its outcome decides whether the refund is
 * owed at all). A refusal that names the dispute is better than a route that
 * assumes it knows which way the bank will go.
 */
export type HandPayoutBlock =
  | { blocked: false }
  | { blocked: true; lost: boolean; message: string };

/**
 * Whether the bank has already taken this order's money.
 *
 * One function because three readers ask it, two of them about money the seller is
 * shown: the hand payout guard above, the payments summary and the dashboard's at-risk
 * card. A fourth reader that asked it its own way would be the second answer to one
 * fact, which is how two screens end up disagreeing about whether money is still at
 * risk. `chargebackLostAt` is written only by the lost-chargeback close, and the amount
 * is written beside it, so either one is the record.
 *
 * An order that carries neither is not a loss, which is the right default: rows written
 * before the columns existed answer `undefined`, and the answer to "did the bank take
 * this money" on such a row is no.
 */
export const chargebackLossRecorded = (order: {
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
  chargebackLossIds?: string[] | null;
}): boolean => {
  const lostMinor = Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0)));
  // The ids arm is the same fact said earlier: the arm that records a loss names the dispute
  // before the roll-up is recomputed from the ledger, and a row in that window is a row the bank
  // has taken money back on. Asking only the figure would report "no loss recorded" for the length
  // of one transaction - the exact sentence row 2053 is about.
  return Boolean(order.chargebackLostAt) || lostMinor > 0 || chargebackLossIdsOf(order).length > 0;
};

/** The disputes whose losses the two loss columns are the sum of, as the row carries them. */
export const chargebackLossIdsOf = (order: {
  chargebackLossIds?: string[] | null;
}): string[] => {
  const ids = (Array.isArray(order.chargebackLossIds) ? order.chargebackLossIds : []).filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  // De-duplicated on read rather than on write: the push is a `push`, and a re-delivered event
  // pushes the same id twice. The list is an identity set, so a repeat is the same fact.
  return [...new Set(ids)];
};

/**
 * The list with one dispute's loss in it, once.
 *
 * Idempotent by identity rather than by arithmetic: the arms that call it run inside a transaction
 * that can be retried, and a push that lands twice would make the roll-up count one dispute's loss
 * twice. The provider's own `pull`/`push` on the column is the same idea; this is what the callers
 * hand it.
 */
export const chargebackLossIdsWith = (ids: readonly string[], disputeId: string): string[] =>
  ids.includes(disputeId) ? [...ids] : [...ids, disputeId];

/**
 * The ids a writer has to name when it records this dispute's loss, beyond the ones already there.
 *
 * A row written before the list existed carries a figure and no ids, and its loss still has an
 * identity: `chargebackDisputeId`, which every arm that recorded a loss wrote. Naming it here is what
 * keeps that loss in the roll-up when a second dispute lands - the alternative is a figure nobody can
 * name, which is the shape this column was added to get rid of.
 *
 * Returns only the ids the row does not already carry, so the caller can `push` the result without
 * duplicating a re-delivery.
 */
export const chargebackLossIdsToName = (
  prior: {
    chargebackLossIds?: string[] | null;
    chargebackLostMinor?: number | null;
    chargebackLostAt?: Date | string | null;
    chargebackDisputeId?: string | null;
  },
  disputeId: string,
): string[] => {
  const named = chargebackLossIdsOf(prior);
  const carriesFigure = Boolean(prior.chargebackLostAt) || Math.max(0, Math.round(Number(prior.chargebackLostMinor ?? 0))) > 0;
  const legacyId = named.length === 0 && carriesFigure ? String(prior.chargebackDisputeId ?? "").trim() : "";
  const wanted = [legacyId, disputeId].filter((id) => id.length > 0);
  return wanted.filter((id, index) => wanted.indexOf(id) === index && !named.includes(id));
};

/** The list without one dispute's loss, for a win that hands the money back. */
export const chargebackLossIdsWithout = (ids: readonly string[], disputeId: string): string[] =>
  ids.filter((id) => id !== disputeId);

/**
 * The same question as a filter: the rows on which no loss is recorded.
 *
 * Written here, beside the function, because the two are one fact. A filter that asked the
 * marker alone was the second answer to it, and it failed in the direction that costs money:
 * a row carrying the amount with the marker never written stayed in the refund queue asking
 * a person to send a refund that the hand-payout guard refuses to pay, because
 * `chargebackLossRecorded` answers true on the amount by itself.
 *
 * Both columns are asked, with both arms, because on Mongo an optional field that was never
 * written is absent rather than null (`packages/libs/mongo/unset.ts`), and an amount of zero
 * is not a loss either. Put it in an AND array: it is itself an AND of two OR clauses.
 */
export const chargebackLossAbsentWhere = () => ({
  AND: [
    unset("chargebackLostAt"),
    {
      OR: [
        { chargebackLostMinor: null },
        { chargebackLostMinor: { isSet: false } },
        { chargebackLostMinor: { lte: 0 } },
      ],
    },
  ],
});

/**
 * The same question as a filter, answered the other way: the rows the bank has already
 * taken the money back on.
 *
 * `chargebackLossRecorded` is the function; this is the clause that asks it of a write's
 * where. A write that decides "no refund is owed" from the loss it read has to make that
 * decision part of the write too, or a loss landing in between queues a refund on a payment
 * the bank already returned.
 */
export const chargebackLossRecordedWhere = () => ({
  OR: [
    { chargebackLostAt: { isSet: true, not: null } },
    { chargebackLostMinor: { gt: 0 } },
    // The named losses, for the window between the id landing and the roll-up being recomputed
    // from the ledger. Same fact as the two above, said by the identity list.
    { chargebackLossIds: { isEmpty: false } },
  ],
});

/**
 * The one sentence a cancellation writes when the payment already came back.
 *
 * It names neither the bank nor cash: a cash-on-delivery order reaches this same arm
 * (row 2516), and "the buyer's bank returned it" describes a bank handing back money
 * that was handed over in cash. The route is the same on both rails; only the words
 * were card-shaped.
 *
 * Exported so the cancel route's answer and the claim's note cannot drift: the buyer
 * reads one of them and the row keeps the other.
 */
export const CHARGEBACK_LOSS_NO_REFUND_NOTE =
  "No refund is owed: this payment was already returned to the buyer when the chargeback was lost.";

/**
 * Why a lost chargeback may not be recorded while the provider could still be holding a refund.
 *
 * Two routes record the same loss - the reconciliation close, and a case decided on a chargeback
 * the shop lost - and the fact that decides whether it is safe is the provider's, not the order's
 * status word. The sentences live here so both routes answer one situation in one vocabulary
 * instead of two that drift, which is the same reason `handPayoutBlockedByDispute` sits beside them.
 *
 * `inflight` is the one that costs money. The case route nulls the order's refund status when it
 * closes on the loss, and a null status is not in `REFUND_SETTLED_ELSEWHERE`, so a refund the
 * provider was already holding settles afterwards, writes `refunded`, and the ledger's reversal is
 * priced against the whole earning - on top of the chargeback debit the close already wrote. One
 * payment, two debits, and the buyer paid twice as well. `succeeded` is the same state after the
 * fact, and `unknown` is a read that cannot say which it is.
 *
 * Null means "none": nothing is live at the provider, so the loss is the whole story and the caller
 * carries on. A state this function does not know answers the `unknown` sentence rather than null,
 * because the safe direction is to refuse a loss that may be wrong, not to write one off.
 */
export const lostChargebackProviderRefusal = (state: string): string | null => {
  if (state === "inflight") {
    return "A refund on this order is still in flight at the payment provider, so recording the loss now would write it off over money that may still reach the buyer. Nothing was changed. Let the refund settle, then record what the bank took.";
  }
  if (state === "succeeded") {
    return "The payment provider shows this order's payment refunded and the bank has taken it back too, so the buyer has the money twice. Recording this as a lost chargeback would close the row over money that has to be recovered, not written off. Nothing was changed: the refund has to be recovered first.";
  }
  if (state === "none") return null;
  return "The payment provider could not be read, so whether this order's pending refund is still live cannot be checked, and that is what decides whether the loss is the whole story. Nothing was changed. Try again, or check the refund in the provider first.";
};

export const handPayoutBlockedByDispute = (order: {
  needsReconciliationAt?: Date | string | null;
  // Read so the sentence can name the control that will actually take the row. The close below
  // refuses anything that is not Paid, and a cancelled order is the shape this was found on: the
  // sentence sent a person to a screen whose control is withheld. Absent on callers that pass a
  // partial row, and then the sentence keeps the shape it had - the guard does not guess a status.
  status?: string | null;
  reconciliationReason?: string | null;
  reconciliationKind?: string | null;
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
  // The disputes whose losses make up that figure (row 2054). The guard asks the same question it always
  // asked - has the bank taken this payment - and the roll-up answers it on the identity as well as the
  // amount, so a row in the window between the id landing and the figure being recomputed is still blocked.
  chargebackLossIds?: string[] | null;
}): HandPayoutBlock => {
  if (chargebackLossRecorded(order)) {
    return {
      blocked: true,
      lost: true,
      // It does not say "the chargeback record closes this": on a row whose refund
      // is already in the refund path, the lost-chargeback close refuses it ("settle
      // that first"), so pointing there would send a person to a 409. What is true on
      // every one of these rows is that the bank returned the money, so nothing should
      // be sent by hand.
      message:
        "This payment was taken back through a chargeback, so the buyer already has the money. Recording a hand payout would pay them twice, so nothing was written and nothing should be sent by hand on this order.",
    };
  }
  if (isDisputeReconciliation(order)) {
    return {
      blocked: true,
      lost: false,
      // Every row this close accepts loses its queued refund, and the gate is what makes that flat:
      // `closeLostChargeback` refuses an inflight, a succeeded and an unreadable refund before any write
      // (reconciliation.ts:907-925) and refuses anything `lostChargebackCloseable` will not take (:938),
      // so on the rows it does accept there is either no refund left to cancel or the write clears the
      // status that carried it. A manual or unverified row gets its own refusal rather than being closed
      // over a live refund.
      // The loss half names what that control takes and what it does. `closeLostChargeback` records the
      // amount the bank took - its dialog asks for exactly that - and refuses both before the bank has
      // decided and on a won dispute. The recording is not a step before the refund: it ends it, writing
      // `refundStatus` and `refundOwedMinor` to null and releasing the reservation the hand refund held,
      // because the buyer already has the money back from the bank. A sentence that said "first" would
      // send a person looking for a second step, on the one screen where the second step is paying the
      // buyer twice.
      // The win half says the row clears itself, because a person who reads only that the refund can
      // be settled "then" goes looking for a place to record the win and there is none:
      // `chargebackWinClearData` clears the stamp on the provider's own event.
      // Two sentences, because the close this row would name refuses a row that is not Paid, and the
      // screen says so: a cancelled order under a dispute printed "record what the bank took on the
      // reconciliation queue" and that queue withheld the control, sending a person in a circle. What
      // takes a non-Paid row is the clear action, which closes it and records what the provider shows
      // rather than a loss - so that is what the sentence names when the status says so.
      // And on the same question again: the clear action is only what takes a non-Paid row where its
      // claim accepts the status. A cancelled order is the row that filed this, and naming the clear
      // there is the circle one layer down - so where the claim refuses, the sentence says the queue
      // cannot close the row and that a person has to.
      message:
        String(order.status ?? "").trim() !== "" && String(order.status ?? "").trim().toLowerCase() !== "paid"
          ? clearActionCompletes(order)
            ? `This order's payment is in a chargeback dispute: the bank may have taken the money back, so nothing was written. This order is ${String(order.status ?? "").trim()}, not Paid, so the reconciliation queue does not record a loss on it: the clear action there closes the row and records what the payment provider shows. If the dispute is won the refund is owed again, and this can be settled then.`
            : `This order's payment is in a chargeback dispute: the bank may have taken the money back, so nothing was written. This order is ${String(order.status ?? "").trim()}, not Paid, so the reconciliation queue does not record a loss on it, and the clear action does not take it either: that action completes a stamped order only while it is still waiting to be paid or abandoned before payment. The queue cannot close this row, so it needs a person. If the dispute is won the refund is owed again, and this can be settled then.`
          : "This order's payment is in a chargeback dispute: the bank may have taken the money back, so nothing was written. Record what the bank took on the reconciliation queue: that closes this row and cancels the refund, because the bank has already returned the buyer's money. If the dispute is won the refund is owed again, and this can be settled then. A win clears this row itself, so nothing has to be recorded for it.",
    };
  }
  return { blocked: false };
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
// `unset()` accepts any string and its computed-key return widens the OR array, so it
// cannot satisfy these literal field/tuple types. A generic key-to-filter signature
// would let this use `unset()` without dropping the field checks.
type NeedsReconciliationUnset = {
  OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }];
};
type ChargebackLossUnset = {
  OR: [{ chargebackLostAt: null }, { chargebackLostAt: { isSet: false } }];
};
type ChargebackIdentityMismatch = {
  chargebackDisputeId: { isSet: true; not: string };
};
type ChargebackLossStampWhere = {
  paymentIntentId: string;
  isDeleted: false;
  AND: [
    NeedsReconciliationUnset,
    ChargebackLossUnset | { OR: [ChargebackLossUnset, ChargebackIdentityMismatch] },
  ];
};

// Typed structurally because this package is shared with browser apps and cannot
// import Prisma's generated where types. The returned where shape is byte-for-byte
// unchanged; these types only stop misspelled fields and invalid filter values.
export const chargebackLossStampWhere = (
  paymentIntentId: string,
  chargebackId?: string | null,
): ChargebackLossStampWhere => {
  const needsReconciliationUnset: NeedsReconciliationUnset = {
    OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }],
  };
  const chargebackLossUnset: ChargebackLossUnset = {
    OR: [{ chargebackLostAt: null }, { chargebackLostAt: { isSet: false } }],
  };
  return {
    paymentIntentId,
    // A soft-deleted order is stamped into a queue it can never appear in, because
    // the queue read filters it out.
    isDeleted: false,
    AND: [
      needsReconciliationUnset,
      // Two questions that used to be one. Without an id the old arm stands: an order
      // carrying a recorded loss is left alone. With one, the loss record answers for
      // itself - an order with no loss is stamped, an order whose loss is another
      // dispute's is stamped again, and a re-delivery of the dispute already recorded
      // matches nothing.
      //
      // A row stamped before the field existed carries no id, and the isSet arm leaves
      // it alone rather than guessing: there is no backfill, and re-stamping a closed
      // order to catch a second dispute that may not exist is the worse of the two
      // errors. The cost is that a second dispute on a payment whose first loss
      // predates this field is not queued, which is what every row does today.
      chargebackId
        ? {
            OR: [
              chargebackLossUnset,
              { chargebackDisputeId: { isSet: true, not: chargebackId } },
            ],
          }
        : chargebackLossUnset,
    ],
  };
};

/**
 * What a won dispute clears on the orders of its payment.
 *
 * The stamp comes off by reason, as before. The loss record comes off too, and that is the
 * part a reader needs the reason for: `chargebackLostMinor` and `chargebackLostAt` mean the
 * loss *currently* recorded for this payment, not a history of every loss ever recorded. A
 * permanent marker would keep a later, distinct chargeback out of the queue for good - the
 * loss stamp excludes a row that carries the marker, so the second dispute would never
 * reach the admin whose job is to close it - while the row still said the bank had taken
 * money on a dispute the bank gave back.
 *
 * Nothing is lost by clearing it: the close writes an audit row naming the amount, the
 * operator and the time, and the audit log is where history lives. A column that means
 * "the loss currently recorded" and an audit trail that means "every loss recorded" are two
 * different questions, and conflating them is how a queue loses a chargeback.
 */
export const chargebackWinClearData = () => ({
  needsReconciliationAt: null,
  reconciliationReason: null,
  // The loss columns and the dispute identity are not cleared here (row 2054). They are the roll-up of
  // the disputes the order names, and one payment can carry more than one loss: this write goes to
  // every order of the payment at once, so clearing here would take a loss off an order whose money
  // the bank kept on a different dispute. The win arm clears them per order, after pulling the one id
  // it is about and recomputing the figure from the ledger - which is also what makes the clearing
  // idempotent rather than an arithmetic guess.
});

/**
 * The where the won arm of the dispute handler writes by, scoped to the dispute it is
 * about.
 *
 * The win used to clear every dispute-stamped order of the payment, and it could not
 * do anything else: the stamp carried no dispute id, so "which dispute was won" was a
 * question the row could not answer, and the answer taken was "all of them". A
 * payment can carry a second chargeback after the first, and then the two questions
 * have different answers: a win on dispute A must leave the loss a person recorded
 * for dispute B exactly where it is, because the bank kept that money. Clearing it
 * takes the figure off the order the hand-payout guard reads, and the ledger's credit
 * arm then has nothing telling it which dispute the money came back for, so it hands
 * the seller the first dispute's loss back as if it were the second's.
 *
 * So the write matches the dispute it is about and the rows that carry no identity at
 * all. A row stamped before the field existed has no id, and a win is the only event
 * that can ever take its stamp off: leaving those alone would hold them forever.
 */
export const chargebackWinClearWhere = (paymentIntentId: string, disputeId: string) => ({
  AND: [
    disputeStampWhere(paymentIntentId),
    {
      OR: [
        { chargebackDisputeId: null },
        { chargebackDisputeId: { isSet: false } },
        // A dispute id that is empty or absent would make this arm match nothing useful and,
        // on a client that drops undefined filters, would leave the OR with a bare `{}` -
        // which matches every stamped row of the payment and widens a win on one dispute to
        // a clear on all of them. The stamp writes `dispute.id` unvalidated, so the guard
        // belongs here, where the id is used to scope a money write.
        ...(String(disputeId ?? "").trim() ? [{ chargebackDisputeId: disputeId }] : []),
      ],
    },
  ],
});

/**
 * What the lost-chargeback control says, in one place.
 *
 * Two rows offer it and they do two different things: on a row whose refund is still
 * pending the close asks the provider and, when nothing is live there, ends the queued
 * refund; on every other row it records the loss and moves nothing. One label for both
 * promised less than the action does on the pending row, where a refund the buyer was owed
 * stops being owed, so the label is keyed to the same question the route asks and cannot
 * drift from the behaviour. `chargebackCloseAsksProvider` is that question on the screen.
 */
export const chargebackCloseLabel = (asksProvider: boolean, besideRefund = false): string =>
  besideRefund
    ? "Record what the bank took, beside the refund"
    : asksProvider
      ? "Record loss, cancel refund"
      : "Record chargeback loss";

/**
 * The sentence under that control, keyed the same way.
 *
 * "Cancelled" and not "abandoned": the refund is a decision someone made that this action
 * ends, and the button above says the same word for the same act. A screen that names one
 * act two ways reads as two different outcomes.
 */
export const chargebackCloseNote = (asksProvider: boolean): string =>
  asksProvider
    ? "The refund on this order is still pending. Recording the loss asks the payment provider first. If it shows nothing live, the loss is recorded and the queued refund is cancelled. If it shows the refund in flight, or already refunded, or it cannot be read, nothing is written and the answer says which."
    : "The chargeback was lost, so the money is the bank's. This records what the bank took and clears the stamp; the order keeps its status, its stock and its refunded amount. This order is held until that is recorded.";

/**
 * What the operator is told after the close, which on the pending row is the only record
 * they see of a refund that will never be sent.
 *
 * The one sentence it replaces said "nothing was moved" on both paths. That is true of the
 * money and false of the decision: on the pending row a refund the buyer was owed is
 * cancelled by this action, and a receipt that does not say so leaves the operator unable
 * to tell what they did. The amounts arrive formatted, because the currency belongs to the
 * caller and this only words the sentence.
 */
/**
 * Why a close records no loss, in words. Each one is a fact about where the money was, not a guess at
 * who absorbed it: the first is a row the platform never collected, the second a wallet that had
 * already paid the earning out, the third a row whose fee is missing so the debit cannot be priced.
 */
const NOTHING_RECORDED_WHY: Record<"never-collected" | "earning-already-gone" | "fee-never-recorded", string> = {
  "never-collected":
    "the money never entered the platform's wallet - the order was charged to the seller for delivery, so the platform did not collect it",
  "earning-already-gone": "the wallet had already given up this order's earning, so there was nothing left to take back",
  "fee-never-recorded":
    "the platform fee was never recorded on this order, so the earning a debit would be priced from cannot be computed",
};

export const chargebackCloseReceipt = (input: {
  /** The loss the ORDER records - the ledger's debit, read back from the row, not the request. */
  lost: string;
  total: string;
  cancelledRefund?: string | null;
  /**
   * What the bank took, when it is not what the order recorded. The two differ whenever the loss
   * is larger than what the shop had earned on the order: the ledger's debit is capped at the
   * earning, and the difference is the platform's to carry. Naming only one of the two figures is
   * what this input exists to stop - a receipt that says 340.00 while the row keeps 306.00 reads as
   * a record of money that is nowhere on the books.
   */
  bankTook?: string | null;
  /** The part of the bank's figure the platform carries: `bankTook` less `lost`, formatted. */
  platformCarried?: string | null;
  /**
   * Why the order records no loss at all, when it records none. The planner writes no debit for a row
   * it will not debit - the platform never collected the money, the wallet had already given up the
   * order's earning, or the fee the debit would be priced from was never recorded - so there is no
   * figure to record and no party this receipt can name as having carried it. Saying "the platform
   * carries the other 487.00" there names the one party that lost nothing, which is why the zero case
   * gets its own sentence rather than the difference clause with a zero in it.
   */
  nothingRecordedBecause?: "never-collected" | "earning-already-gone" | "fee-never-recorded" | null;
}): string => {
  // The opening clause, which is the same on every arm: what the bank took, and - when that is not
  // what the order recorded - the figure that was recorded and who carries the rest.
  const opening = input.nothingRecordedBecause
    ? `The chargeback loss is not recorded on the order: the bank took ${input.bankTook ?? input.lost} of the ${input.total} it charged, and no loss is recorded against the shop, because ${NOTHING_RECORDED_WHY[input.nothingRecordedBecause]}.`
    : input.bankTook && input.bankTook !== input.lost
      ? `The chargeback loss is recorded on the order: the bank took ${input.bankTook} of the ${input.total} it charged, and ${input.lost} of it is recorded as the shop's loss, because the shop had earned no more than that on the order. The platform carries the other ${input.platformCarried}.`
      : `The chargeback loss is recorded on the order: the bank took ${input.lost} of the ${input.total} it charged.`;
  return input.cancelledRefund
    ? `${opening} The queued refund of ${input.cancelledRefund} was cancelled and will not be sent, so the buyer's money came back through the bank instead. The order keeps its status and its stock, and it is no longer in the reconciliation queue.`
    : `${opening} The order keeps its status, its stock and its refunded amount, nothing was moved, and it is no longer in the reconciliation queue.`;
};

/**
 * Whether the clear action's completion claim takes this order at all.
 *
 * The clear completes a stamped order through `completeOrders(..., stampedOrderStatuses())`, and
 * that claim matches the status it is handed and nothing else (`where: { status: { in: statuses } }`).
 * A row in any other status - a cancelled order under a dispute is the one that filed this - falls
 * past the claim and the route answers 409 "no longer waiting to be completed".
 *
 * The queue screen asks this before it offers a control that presses that action, so the sentence
 * and the control answer the same question the route answers. It reads the writer's own list rather
 * than a second copy, for the reason that list exists: two literals is how a screen and a route stop
 * agreeing.
 */
export const clearActionCompletes = (order: { status?: string | null }): boolean =>
  (STAMPED_ORDER_STATUSES as readonly string[]).includes(String(order.status ?? ""));

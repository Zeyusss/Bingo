import { chargebackCloseQueueSentence } from "@packages/utils/chargeback-close-copy";
// The refund queue's one judgement: why this order is on it.
//
// The list of orders is the server's; this is only the sentence an operator
// reads next to each one, kept out of the page so it can be tested without a
// browser. The order's own refundNote is shown underneath as the detail - it is
// what a person needs to act, but it is not the explanation. There is no
// refundError on an order; that field belongs to a case.

import { formatEgp } from "@packages/utils/currency";
import { refundOwedOf } from "@packages/utils/order-status";

export interface RefundQueueRow {
  /**
   * Whether the order behind this row has no history at all, and null when the server could not
   * read it.
   *
   * The screen cannot derive this: the row carries no event count, and an empty list on the client
   * would mean "not fetched" as often as "nothing written". An order created through the app always
   * writes order_placed, so a row with no events did not come through the app - a seed, a hand
   * insert or a restored dump - and a person about to move money on it is owed that fact.
   *
   * Three answers rather than two, because a marker that went quiet on a database hiccup would be
   * worse than no marker: the person would trust the row. null says "we could not tell".
   */
  historyMissing?: boolean | null;
  id: string;
  /**
   * The label the rest of admin prints for this order, "ORD-1044". Absent on a row
   * written before the numbers existed (and on a fixture inserted straight through
   * prisma), which is why the screen keeps a fallback rather than printing a blank.
   */
  orderNumber?: string | null;
  status?: string | null;
  paymentMethod?: string | null;
  total?: number | null;
  refundStatus?: string | null;
  refundNote?: string | null;
  refundOwedMinor?: number | null;
  /**
   * Whether the order's payment is marked as having an unattributed refund, which is the state the
   * clear route ends and the precondition it refuses without. The screen cannot infer it from the
   * status: the mark sits on the order beside the status rather than inside it.
   */
  refundUnattributedAt?: string | null;
  /**
   * The order's case that a recorded figure would land on. The clear route takes a case id and this
   * row carries an order id, so the server joins the two and hands the id over; absent means there
   * is no case to record anything on and the row must not offer the control.
   */
  openCaseId?: string | null;
  /**
   * The order the case above belongs to, when the case is not the row's own.
   *
   * The clear route prices the figure a person types against the total of the order the case
   * belongs to, so this is the order the number will be measured against. On a row whose case sits
   * on a sibling order of the same payment the two differ, and a screen that does not name it asks
   * a person to type against a figure it never shows them. Null when there is no case at all.
   */
  openCaseOrderNumber?: string | null;
  /**
   * When the case sweep first saw this case decided, past its payout deadline, with no
   * payout recorded - null while a person is still inside the day.
   *
   * A hand payout made off-platform and never recorded leaves the case at
   * `manual_pending` for ever, and nothing else on the row says so: the decision exists,
   * the money is where the decision put it, and the only missing thing is the person. The
   * stamp is the case's, so the server joins it onto the order's row.
   */
  handPayoutOverdueAt?: string | null;
  /**
   * Why the sweep can never freeze this order's open case. Only `order_cancelled` reaches a row:
   * the other value, `order_missing`, is stamped on a case whose order row is gone, and this
   * queue's rows come from the orders collection, so that case has nothing to render on. It is
   * recorded on the case and named in the sweep's run summary, and a screen for it is its own row.
   */
  freezeRefusedReason?: string | null;
  /**
   * Whether a person can record a hand payout. The server requires a recorded price.
   */
  canSettle?: boolean | null;
  /** Whether the server can check and record a refund the provider already sent. */
  canConfirmProvider?: boolean | null;
  /**
   * The provider's last reading on this refund, for the hand-payout sentence and nowhere else.
   * `none` is a fact about the order rather than about a reply: no refund is live for it, whether a
   * provider answered that it holds none or the payment method means nothing could be live. The
   * money is a person's to send, and a hand payout cannot pay the buyer twice. `unknown` is a
   * provider that was asked and gave no usable reading, so it may already be sending it. `null` is
   * no reading at all - the row predates the column, or nothing has asked yet, which are one thing
   * to a reader - and those rows keep the plain question. The readings lead a person to different
   * actions, which is why the sentence is chosen from this column and never from `refundNote`, a
   * sentence a person wrote.
   */
  refundProviderState?: "succeeded" | "inflight" | "none" | "unknown" | null;
  refundPriceMissing?: boolean | null;
  /**
   * Which job this row is, decided by the server from the order's state: pay the buyer
   * by hand because nothing was sent, or confirm at the provider before recording a
   * payout because something may still be on its way. The screen cannot work it out
   * from `canSettle` alone, and it must not be read from
   * refundNote, which is a sentence a person wrote.
   */
  settleKind?:
    | "pay_by_hand"
    | "confirm_provider_first"
    | "confirm_provider_only"
    | "close_chargeback_loss"
    // A figure a person typed on a row with no status. Its own kind because the job is its own:
    // nothing was attempted at the provider for this figure and no case owns it - someone read the
    // row and priced what it still owes - so the row must not borrow either of the two sentences
    // that say a provider refund was or was not attempted.
    | "settle_person_priced"
    | null;
  /**
   * The figure the bank took, on the one row whose only job left is to record it (row 1298).
   *
   * The row is not payable by hand and never will be: the bank returned the money. What it needs is
   * a person to confirm the loss by naming it, and the route accepts that figure and no other, so
   * the screen sends the number it was given rather than composing one.
   */
  chargebackLossMinor?: number | null;
  /** The three figures the close will say, computed once on the server. */
  chargebackCloseFigures?: { promisedMinor: number; lossMinor: number; notSentMinor: number } | null;
  /**
   * The order's own column for a chargeback loss, in minor units, carried onto this row with the
   * rest of the order (row 4328).
   *
   * It is a different field from `chargebackLossMinor` above, and the difference is the whole
   * reason this row exists: that one is the figure the close control sends, typed on the arm that
   * OFFERS the control, and it is null on the row that has no control at all - the one listed only
   * so a loss can be seen. The figure on that row is the order's column, and it is already in the
   * payload because the queue's select carries it (`orders.ts:8613`) and the row spreads the order,
   * so reading it needs no new query and no new field on the wire.
   */
  chargebackLostMinor?: number | null;
  /**
   * True when the row is here because a case owns the refund, not because of what
   * the order says. The provider's own refund can leave the order reading
   * "refunded" while the case is still decided + manual_pending, and only the
   * case route can close it - so the row must send the person to the case rather
   * than offer a settle button that is not there.
   */
  settleThroughCase?: boolean | null;
  refundAttempts?: number | null;
  refundLastAttemptAt?: string | null;
  refundedMinor?: number | null;
  /**
   * The money that has actually gone back. The amount to send is the recorded cap
   * less this, so a partial refund that settled after the row was queued is not
   * offered to the operator a second time.
   */
  refundSettledMinor?: number | null;
  /**
   * Set by the server when a chargeback stands between this row and a hand payout,
   * with the sentence to show instead of the invitation. The screen cannot work
   * this out: a queued refund keeps its status while the payment is disputed, so a
   * row here can be one the bank has already refunded.
   */
  handPayoutBlocked?: string | null;
  /** True when the loss is recorded; false when the dispute is still open. */
  handPayoutBlockedLost?: boolean | null;
  /**
   * Why this row offers no control, when it offers none for a reason a person would otherwise have to
   * guess. Set on the row whose loss is recorded and which has no refund left to close - the
   * lost-chargeback close refuses anything not Paid and the settle route refuses a row with no refund
   * waiting, so the row is listed to be seen and carries this sentence instead of a button.
   */
  noActionReason?: string | null;
  /**
   * Set by the server on a row whose payment has a refund on it that could not be
   * attributed to an order, with the sentence both case routes already return for that
   * mark. The screen does not compose its own: one state, one sentence. A row carrying
   * it is not settleable, because the amount still owed cannot be worked out from the
   * record.
   */
  providerCheckNote?: string | null;
  /**
   * The server's own statement that this row is on the queue because the provider and
   * the record disagree, rather than because a refund is waiting to be sent. The screen
   * reads the sentence above, not this; the flag is here so the payload says which kind
   * of row it is in the same way it says which job a settleable one is, and so a second
   * reader of the payload does not have to infer it from a sentence's presence.
   */
  needsProviderCheck?: boolean | null;
  /**
   * When the order was created. It is the floor an attempt cannot be under: a timestamp older
   * than the order is a default rather than an attempt, and `waitedFor` reads it that way so the
   * row says nothing was attempted instead of printing the distance to it.
   */
  createdAt?: string | null;
  updatedAt?: string | null;
  user?: { id?: string | null; name?: string | null; email?: string | null } | null;
  shop?: { id?: string | null; name?: string | null } | null;
}

/**
 * Whether a figure recorded on this row would be read at all.
 *
 * refundStillOwedMinor answers zero for a refunded or disputed order by policy
 * (packages/utils/order-status.ts:504), so a cap recorded on one is inert: the only durable effect
 * of the clear is that the mark disappears, and the mark is the record saying the provider and the
 * order disagree about the money. So the control is not offered there. Asking for both figures
 * instead would be more form than an admin can answer honestly, and a zero attribution recorded to
 * justify it is still a claim nobody made.
 */
export const recordOwedWouldBeRead = (row: RefundQueueRow): boolean =>
  row.refundStatus !== "refunded" && row.refundStatus !== "disputed";

/**
 * Why a figure cannot be sent at all, or null when it can.
 *
 * Only the blank is refused here, and that is the one shape the route must read as "no figure" for
 * every other caller: an absent field leaves the clear exactly as it was before the field existed.
 * So a blank box would clear the mark and record nothing, which is the defect this control exists to
 * stop - the person typed nothing and the screen said it was done. Anything that is not blank goes to
 * the route unparsed, because the route is what judges a figure and it already answers 400 for
 * "abc", for a decimal and for a figure above what the order can still owe.
 */
export const recordOwedNeedsAFigure = (amountText: string): string | null =>
  String(amountText ?? "").trim() === ""
    ? "Type the amount this order still owes, in piastres. Nothing was cleared."
    : null;

/**
 * What to ask before a row is marked settled. A pending refund is one the
 * provider took and may still be sending, and what the action records there is a
 * payout made by hand; "Have you already sent this refund?" reads on that row as
 * "yes, the provider sent it", the opposite of what the route writes.
 */
export const settleConfirmText = (
  // All three required, and all three explicitly nullable: a required parameter cannot follow an
  // optional one, and a default on the provider flag would let the call site omit the one fact the
  // panel must not guess.
  refundStatus: string | null | undefined,
  settleKind: RefundQueueRow["settleKind"] | null,
  /**
   * Whether this row has a provider to ask - the server's own `canConfirmProvider`, the same flag
   * the row's sentence and the "Check provider refund" control read.
   *
   * The panel needs it for the one arm whose promise depends on it. `settleManualOrderRefund`
   * carries both provider refusals inside `if (couldHaveProviderRefund)`, and that flag is
   * `Boolean(order.paymentIntentId)` - so on a cash row nothing is read and nothing can be refused,
   * and a panel saying the system checks for a provider refund would promise a guard that does not
   * run. It is passed in rather than derived here: the row already carries the server's answer, and
   * two places deciding one fact is how the panel and the row came to disagree.
   */
  canConfirmProvider: boolean | null,
  /**
   * The provider's last reading for this row, when the row carries one. Passed in rather than read
   * here, for the same reason `canConfirmProvider` is: the row holds the server's answer, and a
   * second place deciding one fact is how the panel and the row come to disagree.
   *
   * It is read on one arm only - the hand payout. That is the row where a person is deciding whether
   * to send money themselves, and the readings change what is safe: `none` says no refund is live for
   * this order, so a hand payout cannot pay twice, whether a provider answered that or the payment
   * method means nothing could be live; `unknown` is a provider that was asked and could not be read,
   * so it may already be sending it, and paying again is the double payment the queue exists to
   * prevent. `null` is neither reading - nobody asked - and that row keeps the plain question. On
   * every other row the sentence already sends the person to the provider, and a state that changes
   * nothing there would be a fact printed for its own sake.
   */
  refundProviderState?: "succeeded" | "inflight" | "none" | "unknown" | null,
): string =>
  // The kind first: it is the question this dialog asks, and it is the last thing a person
  // reads before the write. A confirm-first row asked "have you already paid the buyer by
  // hand" tells an admin to have done the one thing that is wrong for that row, so each job
  // gets its own sentence. The status switch stays for a row that arrives without a kind.
  // The unverified row first, and it is not the same question as either kind: nobody has been
  // able to read this refund at the provider, so "the provider may already have sent it" is not
  // the thing to say - the person has to go and read it, and the route reads it again and refuses
  // if it still cannot. The kind's own sentence would let a row be recorded on the strength of a
  // read nobody made.
  refundStatus === "unverified"
    ? "Nobody has been able to read this refund at the payment provider. Check it there first - this route asks again, and refuses if it still cannot read it - then record the payout here: this marks the order refunded and takes it off the queue."
    : settleKind === "settle_person_priced"
    ? canConfirmProvider === true
      ? "A person recorded this amount as what the order still owes - a figure someone entered, not one the payment provider reports. Use \"Check provider refund\" first: it asks the provider and sends no money from here. Then record here only a payout you have already made by hand, with the reference that transfer carries; recording it marks the order refunded and takes the row off the queue."
      : canConfirmProvider === false
        ? "A person recorded this amount as what the order still owes - a figure someone entered, not one the payment provider reports. No provider check is available on this row. Record it only if you have already paid the buyer by hand, with the reference that transfer carries; recording it marks the order refunded and takes the row off the queue."
        : "A person recorded this amount as what the order still owes - a figure someone entered, not one the payment provider reports. We could not tell whether a provider check applies to this row. This screen offers no way to ask; the provider's own records are where that question is answered. Record it only if you have already paid the buyer by hand, with the reference that transfer carries; recording it marks the order refunded and takes the row off the queue."
    : settleKind === "pay_by_hand"
    ? refundProviderState === "none"
      ? "The payment provider was never sent this refund, so a payout recorded here cannot pay the buyer twice. This marks the order refunded and takes it off the queue."
      : refundProviderState === "unknown"
        ? "The payment provider was asked about this refund and did not answer, so it may already be sending it. Check it at the provider before you pay the buyer again: this records a payout you have made by hand, marks the order refunded and takes it off the queue."
        : "Have you already refunded the buyer by hand? This marks the order refunded and takes it off the queue."
    : settleKind === "close_chargeback_loss"
      ? "The bank already returned this money to the buyer, so nothing is sent from here. Confirming records the loss on the order and closes this row; it does not pay anyone."
    : settleKind === "confirm_provider_first"
      ? "The provider may already have sent this refund, or may still be sending it. Check it at the provider first, then record the payout here: this marks the order refunded and takes it off the queue."
      : refundStatus === "pending"
        ? "The payment provider may still be sending this refund. Continue only if you have already paid the buyer by hand: this records your payout, marks the order refunded and takes it off the queue."
        : "Have you already sent this refund? This marks the order refunded and takes it off the queue.";

/**
 * What the row's button offers, in the row's own words.
 *
 * Two jobs share one queue: paying a buyer the provider never paid, and confirming a
 * payout that may already have gone. A button reading "Mark settled" on both leaves the
 * person to work out which they are doing from the note underneath.
 */
export const settleActionLabel = (kind?: RefundQueueRow["settleKind"]): string =>
  kind === "settle_person_priced"
    ? "Record the hand payout"
    : kind === "pay_by_hand"
    ? "Record a hand payout"
    : kind === "confirm_provider_first"
      ? "Confirm, then record it"
      : kind === "close_chargeback_loss"
        ? "Record the loss and close"
        : "Mark settled";

/**
 * The figure a settle answered with, or null when it did not send a readable one.
 *
 * Not defaulted to zero: an answer with no figure is a different thing from an
 * answer whose figure is zero, and the sentence below says which one happened.
 */
const recordedMinorFrom = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const minor = Number(value);
  return Number.isFinite(minor) ? Math.round(minor) : null;
};

/**
 * What the screen says after a settle lands.
 *
 * The route answers with the figure it recorded, and the screen used to drop it: a
 * row with nothing left to send answers 200 with a zero amount, leaves the queue, and
 * the notice read exactly like the one after a real payout. The only evidence that no
 * money moved was a ledger row that was never written (row 1274).
 *
 * Each sentence says only what the answer carries. The zero sentence says a payout
 * was not recorded and does not say why, because the route reaches zero by more than
 * one path: the whole refund already went back, or the row could not be priced at
 * all. The provider sentence carries no figure at all, because that arm answers with
 * the order's total and says nothing about what the provider sent back, and on a
 * partial refund the two are different numbers.
 */
export const settleNoticeText = (
  answer?: {
    providerRefund?: boolean | null;
    amountMinor?: number | string | null;
    closedAsChargebackLoss?: boolean | null;
    /** The route's own sentence for the close arm, which this notice prints rather than composing one. */
    message?: string | null;
  } | null,
): string => {
  // Row 1298's arm. The route closes a row whose loss covers the refund without sending anything,
  // and answers `closedAsChargebackLoss` with the figure the bank took - but this notice read only
  // `amountMinor`, which is zero on that arm, so it printed "Marked refunded, with no payout
  // recorded ... The order has left the queue." Both halves were false: the order is deliberately
  // not marked refunded (a refunded row is priced at the whole order by netRevenueOf, and the
  // chargeback debit already carries the loss), and the queue's own selection is what decides
  // whether the row leaves. The sentence names the loss and claims nothing about either.
  if (answer?.closedAsChargebackLoss) {
    // The route already answers this arm with its own sentence (`chargebackLossClosedNote`, sent as
    // `message` beside the flag). Printing that instead of composing a second one keeps the fact in
    // the one module that owns it, so the screen cannot drift from the record it reports. The
    // fallback is for an answer that carries the flag and no sentence, which no route does today;
    // it says less rather than inventing a figure.
    const said =
      typeof (answer as { message?: unknown }).message === "string"
        ? String((answer as { message?: unknown }).message).trim()
        : "";
    return said || "Closed on the chargeback loss: nothing was sent from here and no refund is owed on this row.";
  }
  const recordedMinor = recordedMinorFrom(answer?.amountMinor);
  if (answer?.providerRefund) {
    // This arm answers with the order's total and with nothing about what the provider
    // sent back. On a partial refund those are two different numbers, so naming the
    // total beside "had already refunded" tells the person deciding about money that the
    // buyer got the whole order back. The sentence carries no figure, which is also the
    // honest answer for a row whose total is zero or missing: the route had no figure to
    // send, and a printed 0.00 would assert a total nobody recorded.
    return "The payment provider had already refunded this order. It is marked refunded and has left the queue.";
  }
  if (recordedMinor === null) {
    return "Marked refunded. The order has left the queue, and the amount recorded was not reported.";
  }
  if (recordedMinor === 0) {
    return "Marked refunded, with no payout recorded: no money was sent from here. The order has left the queue.";
  }
  return `Marked refunded, ${formatEgp(recordedMinor / 100)} recorded as paid back by hand. The order has left the queue.`;
};

/**
 * Whether money provably moved at the provider.
 *
 * Two facts establish it and either one is enough: `refundSettledMinor` above zero, or the order
 * itself reading refunded. A recorded cap is neither. The refund route stamps a cap as the source
 * when an attempt leaves the buyer owed money, and on a failed or still-parked attempt nothing
 * settled while the cap is there, so a cap on its own says a figure was recorded and nothing about
 * what was sent.
 */
export function providerSent(order: RefundQueueRow): boolean {
  if (Number(order.refundSettledMinor ?? 0) > 0) return true;
  return order.refundStatus === "refunded";
}

/**
 * Whether the reason above already says the row's own hand-started note.
 *
 * The case-owned row states the hand obligation in its reason, so printing the note underneath it
 * would say the same fact twice - and it is the note's imperative ("Record where the money went")
 * that invites a control the row does not have. Only this arm folds the note in: on a
 * manual_pending row with money still owed the note is the instruction, and it stays.
 */
export function reasonStatesTheHandNote(order: RefundQueueRow): boolean {
  return Boolean(order.refundNote) && Boolean(order.settleThroughCase) && providerSent(order);
}

/**
 * Whether the reason above already says the provider fact.
 *
 * The same shape as `reasonStatesTheHandNote`, for the other sentence the row can carry twice: the
 * reason prints `providerCheckNote` when there is one, so the note underneath it is either the same
 * fact again or an instruction written for a row that is not this one - a hand refund's imperative
 * under a sentence that says the provider has to be read first.
 */
export function reasonStatesTheProviderNote(order: RefundQueueRow): boolean {
  const note = order.providerCheckNote;
  if (!note) return false;
  // Asked of the reason rather than of the field. The field's presence used to be the answer, and
  // the close arm's reorder made that wrong in one direction and the blocked short-circuit had
  // always made it wrong in the other: a row whose reason returned something else printed no
  // provider sentence, and this still answered true, so the caller suppressed the order's own note
  // for a warning that appeared nowhere. Whatever the reason prints is the only thing that can
  // answer whether it printed this.
  return refundReason(order).includes(note);
}

/** Why a refund needs a person, in words that say what has to happen. */
export function refundReason(order: RefundQueueRow): string {
  // The close arm first, and it has to be: the blocked sentence below is what a lost-chargeback row
  // carries, and it says why nothing is sent without saying what the three figures are - so with the
  // short-circuit ahead of this arm the row printed "nothing is owed on this row" and the sentence
  // that names the promise, the return and the remainder never appeared on the screen at all. The
  // case beside this one fed `handPayoutBlocked: null` and passed anyway, which is how it stayed
  // green. A payload with no figures (a row read by an older build) falls through to that sentence
  // rather than to a blank line, and the loss being zero means there is nothing to name.
  if (order.settleKind === "close_chargeback_loss") {
    // A row the provider has to be read on first, and it governs. The route refuses the close on
    // the drift mark before it reads the loss, and the queue withholds the control on the same
    // fact - so the figures here would name a close nobody can press while the sentence invited
    // one. The warning is the answer until the mark is cleared, and printing it here is also what
    // lets the helper below answer honestly about whether it printed.
    if (order.providerCheckNote) return order.providerCheckNote;
    const figures = order.chargebackCloseFigures;
    // The status goes with the figures, because on a row that is not Paid the press records a fact
    // about money rather than completing the order, and the sentence says which it is.
    if (figures && figures.lossMinor > 0)
      return chargebackCloseQueueSentence(figures, { orderStatus: order.status });
    // No figures on a row whose only action is this close: an older payload, or a row whose loss
    // figure reads zero. Say what the blocked sentence says, or nothing - never fall through to a
    // price arm below, which would describe a payout this row does not have.
    return order.handPayoutBlocked ?? "";
  }
  // Then, before any invitation: a row a chargeback already took back must not
  // read as something to send. The server's sentence says why, and it replaces the
  // "send it by hand" line rather than sitting beside it.
  if (order.handPayoutBlocked) return order.handPayoutBlocked;
  // Then the row whose money the record cannot place. Its sentence is the server's, the
  // one both case routes return, because what has to happen here is the same thing: find
  // out what the provider did before anything is written. No settle button sits under it -
  // the server withholds canSettle on the same stamp - so the row cannot invite the payout
  // it is warning about.
  if (order.providerCheckNote) return order.providerCheckNote;
  // The clock the sweep keeps. It sits after the two refusals above on purpose: on a row
  // the bank has taken back, or one whose money the record cannot place, the answer is
  // that refusal and not "pay this" - a single overdue badge would tell an admin to do the
  // wrong thing. It sits before the price arms because the amount here is the case's
  // decision, not the order's.
  //
  // The exit is named, because a mark with no exit hands someone a problem with nowhere to
  // go: the settle control is on this row, and if the reservation is gone the case has to
  // be reopened first.
  // "not fully recorded", not "no payout has been recorded": the stamp stands on a part-paid
  // case too, where a payout WAS recorded for part of it, so the old words were false in the one
  // state the badge exists to flag. Nothing above this arm reads the settled figure - the two
  // refusals above are `handPayoutBlocked` and `providerCheckNote`, and no other line in this
  // function touches refundedMinor or refundSettledMinor - so a part-paid row reaches here like
  // any other stamped one and this sentence has to be true on both. The refusal that does read
  // the settled figure is in order-service (cases.ts, the reopen path), not here. The
  // order-service sentence for the same mark says "its payout is not fully recorded"; this now
  // says the same thing in the same words.
  if (order.handPayoutOverdueAt) {
    return "This case was decided over a day ago and its payout is not fully recorded. Open the case to record it, or reopen it if the money cannot be settled there.";
  }
  // The case the sweep can never freeze. It sits after the two refusals above for the same
  // reason the overdue arm does, and before the price arms because what is wrong here is not a
  // figure: the case has no money held and no pass will decide it, so the work is a person
  // opening it and deciding. The sentence says that, and says the state rather than guessing at
  // the order's status - `order_cancelled` and `order_closed` are the two the sweep records.
  // Keyed on the exact value, not on the field being set: `order_missing` is never shown here,
  // because a case with no order behind it has no row in this queue. A sentence for it would be a
  // claim the screen cannot keep.
  if (order.freezeRefusedReason === "order_cancelled") {
    return "The case sweep could not hold this order's money because the order is cancelled, so nothing will decide this case on its own. Open the case and decide it.";
  }
  if (order.refundPriceMissing) {
    return order.canConfirmProvider
      ? "No refund amount is recorded. Check the provider. If it did not send a refund, leave this order in the queue."
      : "No refund amount is recorded. Leave this order in the queue and do not pay from the order total.";
  }
  // The provider's event writes "refunded" on the order, so the switch below has
  // no state to read: what needs a person is the case, not the money.
  // Only where money moved. The sentence asserts the provider sent it, and neither a case flag nor
  // a recorded cap supports that: `settleThroughCase` is true on any order a case at manual_pending
  // + decided is waiting on, and a cap is written by the refund route when an attempt leaves the
  // buyer owed money, with nothing settled on a failed or parked attempt. Those rows fall through
  // to the manual_pending arm below, which has the sentence for an amount the record does not carry
  // (row 2786) and the still-owed one when a figure was recorded (row 2790).
  if (order.settleThroughCase && providerSent(order)) {
    // One sentence, not two. On these rows the provider has sent the money AND a person began a
    // hand payout that the case decided as the remainder - two facts about one live obligation, not
    // a stale record, which is why the note is folded in here rather than deleted from the order.
    // Printed separately the pair pointed in opposite directions and the single control then chose
    // for the reader without saying why. The action named is the one the row actually has: the
    // control opens the case, and `canSettle` is false on these rows (only "manual" or a stuck
    // "pending" is settleable), so an instruction to record where the money went invited a control
    // that is not there.
    return order.refundNote
      ? "The payment provider has already sent the refund on this order, and the rest it still owes was decided by hand and has not been finished. Open the case to settle it."
      // Not "still open": the arm that puts a row here selects `status: "decided"` with the refund
      // at `manual_pending` (orders.ts:7408), so the case this sentence describes is decided and
      // waiting for a person to record the payout - none of that population is open. The sentence
      // is telling a reader why the row is on their queue, and "open" was doing duty for "there is
      // a case you still have to deal with"; what it says now is the work, not a status the case
      // does not hold. The instruction after it is unchanged: opening the case and settling it is
      // still the one control these rows have.
      : "The payment provider already sent this refund, and a case on this order was decided and is waiting for the hand payout to be recorded. Open the case and settle it to close it.";
  }
  // The field first, because it says which job this is without reading a note. The
  // status switch below stays for a row that arrives without it.
  if (order.settleKind === "pay_by_hand") {
    // Cash on delivery: no provider refund was ever attempted, so this row must not
    // borrow the words of one that was refused. What it says is what happened.
    return "This order was paid cash on delivery, so no provider refund was attempted. Refund the buyer by hand, then record it here.";
  }
  if (order.settleKind === "settle_person_priced") {
    // The figure is on the row and the amount cell prints it. What the cell cannot say is who put
    // it there: a number the code computed from the order and a number a person typed are the same
    // digits, and only one of them is a claim about what the buyer is owed rather than an
    // arithmetic over what the order says.
    // The row renders a "Check provider refund" control only when it has a payment intent to ask
    // about (`canConfirmProvider`, RefundsTable). Saying the control is absent on a row that shows
    // it, and promising it on a row that does not, are both false - so the sentence follows the
    // row. What does not vary is the safeguard: record only a payout already made by hand, because
    // the transfer is the person's and nothing here sends one.
    //
    // Neither sentence claims an outcome at the provider, and neither promises a check the row
    // cannot support: the button arm says only that the check sends no money from here (the route
    // asks a question; on one answer it closes the row on the provider's own refund), and the
    // no-button arm says only that no check is available - not that nothing is owed or that the
    // provider has nothing to send.
    const figure =
      "A person recorded this amount as what the order still owes - a figure someone entered, not one the payment provider reports.";
    // Three states, not two, because "we could not read the flag" is neither answer: the control
    // renders only when the flag is truthy, so a null row shows no "Check provider refund" and
    // naming one would point at a button that is not there - while saying there is no check would
    // deny a check nobody has ruled out. Unknown says what it is and where the answer lives, and
    // nothing about where the money is: a row that cannot tell whether a check applies cannot say
    // the refund is with the provider, because that is the thing a check would establish.
    return order.canConfirmProvider === true
      ? `${figure} Use "Check provider refund" first: it asks the provider and sends no money from here. Then record here only a payout you have already made by hand.`
      : order.canConfirmProvider === false
        ? `${figure} No provider check is available on this row. Record it only if you have already paid the buyer by hand.`
        : `${figure} We could not tell whether a provider check applies to this row. This screen offers no way to ask; the provider's own records are where that question is answered. Record it only if you have already paid the buyer by hand.`;
  }
  if (order.settleKind === "confirm_provider_first") {
    // Two writers park a row here and neither knows what the provider did: a refund
    // whose state could not be read, and one the day-later sweep could not confirm. The
    // sentence says exactly that rather than claiming the money went, or that it did not.
    return "Whether the payment provider already sent this refund is not known from the order. Check it at the provider before recording a payout here.";
  }
  switch (order.refundStatus) {
    case "manual_pending": {
      // Three shapes reach this state and the figure beside each one decides the sentence.
      const owed = refundOutstanding(order);
      if (owed === null) {
        // No amount on the record, which the cell prints as "No amount recorded": "Finish it"
        // has no object, and "record where the money went" invites a payout on a row where
        // nothing here says what is owed, which is the one thing this queue exists to prevent.
        // So the row is sent to the order, where the case is, and told not to pay before
        // reading it. The caption and button under it already say "No case is waiting on this"
        // and "Open the order", so the sentence does not repeat where.
        //
        // The words are the order page's own: it prints "Case state" and "What has happened on
        // this case", and a sentence that names "the ledger" makes the operator translate a word
        // that appears on no screen they are being sent to.
        return "A hand refund was started on this order and the amount it was for is not recorded here. Open the order and read what has happened on the case before paying anything.";
      }
      if (owed === 0) {
        // The cap is recorded and fully settled, so the cell says "Nothing left to refund" and
        // "Finish it" points at nothing. What is left to do is write down where the money went,
        // so the row can leave the queue.
        return "A hand refund was started and has not been finished. Record where the money went.";
      }
      return "A hand refund was started and has not been finished. Finish it, or record where the money went.";
    }
    case "manual":
      return "The payment provider could not send this refund, so it has to be sent by hand.";
    case "pending": {
      const attempts = Number(order.refundAttempts ?? 0);
      // A fresh obligation reaches this state before the first send: the refund record is written
      // ahead of the provider call so a crash cannot lose it. At zero attempts the retry sentence
      // described something that had not happened yet - and this row cannot be told from one whose
      // process died between the record and the call, so the sentence claims only what both share:
      // a refund is recorded, it has not settled, and the next sweep asks the provider before a
      // person is asked. It does not say a send started, because on one of those two rows none did.
      if (attempts === 0) {
        return "A refund is recorded for this order and has not settled yet. The sweep checks with the provider before a person is asked.";
      }
      return `Automatic retries have not settled this refund after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}. It needs a person now.`;
    }
    default:
      return "This order has a refund that needs a person.";
  }
}

/**
 * What a person still has to send.
 *
 * `refundOwedMinor` is the cap the queue recorded when it parked the row, and
 * nothing lowers it when money moves afterwards. `refundSettledMinor` is the money
 * that actually went back. Neither is the answer alone, and the settle route pays
 * `refundStillOwedMinor` - the cap less the money back - so this screen asks
 * `refundOwedOf`, the same reader the seller's order card and the payments page
 * ask, and shows the figure it answers (row 1275). Two screens naming different
 * amounts for one order is the defect this queue exists to avoid, and the way to
 * keep that from happening is to have one reader rather than two that agree.
 */
/**
 * The figure to name as a queue row's cap, in major units, or null when there is none to name.
 *
 * The row's ENVELOPE is the cap the queue recorded when it parked the row (`refundOwedMinor`), and
 * the settle route pays that cap less the money back - so naming the order's total beside "still
 * owed 200.00" told a person "of 500.00" and left them expecting 300.00 the route will never send.
 * The total answers only for a row that recorded no cap, where it is the only figure there is, and
 * a row with neither answers null rather than a cap of zero.
 */
export function refundCapOf(order: RefundQueueRow): number | null {
  const recorded = order.refundOwedMinor;
  if (recorded !== null && recorded !== undefined && Number.isFinite(Number(recorded)) && Number(recorded) > 0) {
    return Number(recorded) / 100;
  }
  const total = Number(order.total ?? 0);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * How much the row's own record claims went back PAST what the order was worth, in major units, or 0.
 *
 * `refundedMinor` above the order's total means the record claims more money returned than the order
 * was worth - the anomaly the refunded-minor instrument exists to catch. The queue's "what is left"
 * figure cannot show it: `refundOutstanding` subtracts the record from the total and clamps at zero,
 * so an over-recorded row reads as fully refunded and the excess is printed nowhere. The queue is
 * where a person would act on it, so the row says it.
 *
 * 0 for a row that is at or under its total, and for a row with no total to compare against: an
 * order worth nothing cannot be over-refunded in any way this line could state honestly.
 */
export function refundRecordAboveTotal(order: RefundQueueRow): number {
  const recorded = Number(order.refundedMinor ?? 0) / 100;
  const total = Number(order.total ?? 0);
  if (!Number.isFinite(recorded) || !Number.isFinite(total) || total <= 0) return 0;
  const excess = recorded - total;
  // To the cent, because the column is a count of minor units: every real excess is a whole number of
  // cents, so the only thing the division and the subtraction can add is representation noise -
  // 62033 against 500 is 120.33000000000004. This is not a printed figure only: the row compares it
  // (`aboveTotal > 0`) as well as printing it, so what it returns has to be a number that can be
  // compared, not one that happens to survive a formatter.
  const rounded = Math.round(excess * 100) / 100;
  return rounded > 0 ? rounded : 0;
}

/**
 * The loss the bank took on this row, in major units, or 0 when it recorded none (row 4328).
 *
 * The queue's amount slot printed a phrase on this row and a figure on every row beside it, so a
 * person working the queue could see that a loss existed and not how much without opening the order
 * - which is the work the queue exists to save, on the row whose own sentence says it is listed so
 * the loss can be seen.
 *
 * `chargebackLostMinor` and not `chargebackLossMinor`: the second is the figure the close control
 * sends and is null on exactly the row that has no control. Minor units in, major units out, like
 * every other reader in this file - the column is written in minor units and the screen prints
 * `formatEgp`.
 */
export function chargebackLossOf(order: RefundQueueRow): number {
  const recorded = Number(order.chargebackLostMinor ?? 0);
  return Number.isFinite(recorded) && recorded > 0 ? recorded / 100 : 0;
}

export function refundOutstanding(order: RefundQueueRow): number | null {
  const raw = order.refundOwedMinor;
  const recorded = raw === null || raw === undefined ? null : Number(raw);

  // Every state the queue holds, not only the hand refunds: a pending refund is in
  // the queue because it stopped retrying, so the money is not back either.
  const queued =
    order.refundStatus === "manual" ||
    order.refundStatus === "manual_pending" ||
    order.refundStatus === "pending";

  const hasCap = recorded !== null && Number.isFinite(recorded) && recorded > 0;
  if (hasCap) return refundOwedOf(order);

  // No cap recorded on a row the queue holds: absent, or the 0 the old arithmetic
  // wrote from a reservation. That is not "nothing owed" - the screen says so rather
  // than clearing it - and the settle route prices it from the order less the money
  // back when a person confirms at the provider. Naming a figure here is a change to
  // what this screen promises, so it stays a separate decision.
  if (queued) return null;

  // What is left of the states that are not a hand refund, from `refundedMinor` and
  // the order. This is the one place in the file that does not ask the shared reader,
  // and the queue's own query does not return these rows - the case-driven rows that
  // do arrive carry `settleThroughCase` and the table prints the case sentence before
  // it ever asks for a figure. The seller's card prices the same row from
  // `refundSettledMinor` instead, so unifying the two is a decision about which number
  // is right rather than a tidy-up (row 1275 records the difference, with the shapes).
  const refunded = Number(order.refundedMinor ?? 0) / 100;
  const outstanding = Number(order.total ?? 0) - refunded;
  return outstanding > 0 ? outstanding : 0;
}

/**
 * Whether the settle route will refuse this row's payout for carrying no reference.
 *
 * It is about ONE arm: the payout a person records. The route answers the provider-only arm
 * ("check whether the provider already sent it") before it ever reads a reference, so that arm
 * carries no such requirement and this predicate must not be applied to it - doing so disables a
 * control the route would have accepted, with no field on screen to satisfy it.
 *
 * On the payout arm the route asks two things: something is still owed
 * (`refundPayoutPrice(order).owedMinor > 0`, packages/utils/order-status.ts) and a reference came
 * with the body (`handPayoutReference`, packages/utils/hand-payout-reference.ts). This is the
 * screen's half of that question, and it is a COPY of the route's condition rather than a shared
 * reader: the route prices from `refundPayoutPrice`, this screen from `refundOwedOf` inside
 * `refundOutstanding` above, and that function's own comment records that the two can name
 * different figures for one order (row 1275).
 *
 * The copy is deliberately the LENIENT half - not the conservative one. It disables only when this
 * screen's own figure is above zero and leaves the button live when it has no figure at all,
 * because the route prices a row this screen cannot; a conservative gate would block in the
 * doubtful case, and on this screen blocking is the expensive direction. So on the payout arm it
 * is a convenience that never blocks an action the route would allow, and where the two figures
 * disagree the route is still the guard.
 */
export const settleNeedsReference = (row: RefundQueueRow): boolean =>
  (refundOutstanding(row) ?? 0) > 0;

/**
 * The three answers the reference field needs, which the boolean above cannot give.
 *
 * `refundOutstanding` answers null for a queued row with no recorded cap - manual, manual_pending or
 * pending - and its own comment says that state is not "nothing owed". `settleNeedsReference` folds
 * that null into `false`, which is right for the BUTTON (the route prices the row at settle time, so
 * the screen must not block an action the route would allow) and wrong for the COPY: the dialog read
 * the same false as "nothing is owed on this row, so it can be recorded without it", the label
 * dropped "(required)", and the click was what discovered the money. The route refuses then, with
 * `owedMinor > 0 && !reference`.
 *
 * So the screen carries three states rather than two. Unknown keeps the button live and the label
 * unmarked, and says in words that the figure is priced when it is recorded and that a reference
 * will be asked for if money is still owed. Demanding a reference for a figure nobody can see would
 * be a dead end for the person holding the row.
 */
export type SettleReferenceState = "required" | "optional" | "unknown";

export const settleReferenceState = (row: RefundQueueRow): SettleReferenceState => {
  const owed = refundOutstanding(row);
  if (owed === null) return "unknown";
  return owed > 0 ? "required" : "optional";
};

/**
 * The row's whole attempt line: the stamp's distance and the count beside it, read together.
 *
 * Row 957: the label was the stamp alone. `waitedFor` answers "not attempted yet" for an absent,
 * unparseable or pre-order stamp, and the count was appended after it - so a row read "not attempted
 * yet · 4 attempts" directly under a sentence saying the retries stopped "after 4 attempts". Two
 * facts, one line, contradicting each other.
 *
 * The count is the fact that survives a missing stamp: it is written by the attempts themselves,
 * while the stamp is one column that can be absent on a row written by an older build. So where the
 * count says attempts happened and the stamp cannot date one, the line says exactly that instead of
 * claiming nothing was tried.
 */
export function lastAttemptLine(
  row: Pick<RefundQueueRow, "refundLastAttemptAt" | "createdAt" | "refundAttempts">,
): string {
  const count = typeof row.refundAttempts === "number" && row.refundAttempts > 0 ? row.refundAttempts : 0;
  const countWords = count > 0 ? `${count} ${count === 1 ? "attempt" : "attempts"}` : "";
  const when = waitedFor(row.refundLastAttemptAt, row.createdAt);
  if (when === "not attempted yet" && count > 0) {
    return `${countWords} recorded, no attempt time on record`;
  }
  return count > 0 ? `last attempt ${when} \u00b7 ${countWords}` : `last attempt ${when}`;
}

/**
 * "3 days ago", "just now": how long the money has been waiting.
 *
 * `notBefore` is the order's own creation, and it is the floor an attempt cannot be under: a
 * refund attempt on an order that did not exist yet is not an attempt. The queue printed
 * "last attempt 2538 days ago" on a row nothing had ever tried - the timestamp was a default, and
 * the formatter rendered the distance to it as a real elapsed time, which tells an operator the row
 * is ancient and possibly already handled when the truth is the opposite.
 *
 * The order's creation rather than a platform-start constant, because there is no such constant in
 * the repo: any date chosen here would be a date nobody recorded. What the row can prove is that an
 * attempt older than the order is not an attempt, and that is the line this draws.
 */
export function waitedFor(since?: string | null, notBefore?: string | null): string {
  if (!since) return "not attempted yet";
  const at = new Date(since).getTime();
  if (!Number.isFinite(at)) return "not attempted yet";
  const floor = notBefore ? new Date(notBefore).getTime() : NaN;
  if (Number.isFinite(floor) && at < floor) return "not attempted yet";
  const minutes = Math.floor((Date.now() - at) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

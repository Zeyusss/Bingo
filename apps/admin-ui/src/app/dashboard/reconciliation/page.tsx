"use client";

// The orders a person has to decide about.
//
// The reconciliation stamp is written when a payment lands on an order whose
// stock the sweep had already released: the money is with the shop, the units
// are back in the pool, and `claimableOrderWhere` refuses to complete the order
// by design. Until this screen existed the only thing that said so was the one
// notification written at stamp time, and an admin who missed it had no list, no
// filter and no way to find the order again.
//
// This is a list with the action beside the row. The action is the route that
// already exists - POST /order/api/admin-clear-reconciliation/:orderId - which
// re-checks the units, refuses with a reason when they are still gone, and
// completes the order in the same write that clears the stamp. Nothing here
// decides anything: it shows the queue and sends the decision.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { clampPage } from "@packages/utils/list-page";
import {
  readStateHasAnswer,
  readStateIsWaiting,
  readStateOf,
  type ReadState,
} from "@packages/utils/query-read-state";
import { formatEgp } from "@packages/utils/currency";
import { CHARGEBACK_AMOUNT_HINT, chargebackAmountOf } from "@/utils/chargeback-amount";
import { chargebackPanelAmountSentence } from "@packages/utils/chargeback-close-copy";
import { REFUND_DECIDED_STATES, refundStillOwedMinor } from "@packages/utils/order-status";
import { refundReducibleByOperator } from "@packages/utils/reconciliation-chargeback";
import { isRefundState } from "@packages/utils/refund-in-flight";
import { isCashOnDelivery } from "@packages/utils/payment-method";
import { orderReferenceOf } from "@packages/utils/order-number";
import {
  COMPLETION_REFUSED_RECONCILIATION_REASON,
  isDisputeReconciliation,
  isCompletionRefusedReconciliation,
  isLostClaimReconciliation,
  isPaymentUnconfirmedAtExpiry,
  isProviderUnreachableAtExpiry,
  isStrandedPaymentReconciliation,
} from "@packages/utils/reconciliation-reason";
import {
  chargebackCloseLabel,
  chargebackCloseNote,
  clearActionCompletes,
  lostChargebackCloseable,
} from "@packages/utils/reconciliation-chargeback";
import { AlertTriangle, ChevronLeft, ChevronRight, Copy, RefreshCw } from "lucide-react";
import { useAdminStepUp, withStepUp } from "../../../utils/adminStepUp";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { CONFIRM_UNKNOWN_MESSAGE } from "../../../utils/write-outcome";
import { LAYER } from "@packages/utils/layers";

const PAGE_SIZE = 20;

/**
 * Row 1193. Two stamps mean the decision is owed somewhere else.
 *
 * The sweep writes these when it could not establish that money was taken - the provider still
 * reported the payment open, or the provider could not be asked at all - and the clear on this
 * screen completes the order as Paid. The route now refuses that for both kinds, so the control
 * here would be a button that always refuses: a lie, and the failure the reviewer found in
 * #1131, where a true refusal told the person nothing they could do.
 *
 * So the row stays, says what it is waiting for, and points at the screen where the decision is
 * recorded. Nothing on this screen writes for these rows, and nothing on the work queue moves
 * them either: the decision is a record on the work item, and recording it does not move the
 * order. There is no exit from this screen or that one today, and the sentence says so rather
 * than naming one that does not exist.
 */
export const decisionOwedOnExpiryQueue = (row: {
  reconciliationKind?: string | null;
  reconciliationReason?: string | null;
}): boolean => isPaymentUnconfirmedAtExpiry(row) || isProviderUnreachableAtExpiry(row);

/** What this row is waiting for, in the words a person working it needs. */
export const decisionOwedSentence = (row: {
  reconciliationKind?: string | null;
  reconciliationReason?: string | null;
}): string =>
  isPaymentUnconfirmedAtExpiry(row)
    ? "The provider still reported this payment as open when the checkout window ended, so nothing here is a sale yet. The decision is owed on the expiry queue: record what the payment did there. Recording it does not move this order."
    : "The provider could not be asked what this payment did when the checkout window ended, so nothing here is a sale yet. The decision is owed on the expiry queue: record what the payment did there. Recording it does not move this order.";

export type ReconciliationQueueRow = {
  id: string;
  // The number the buyer's page prints. Absent on a row written before the numbers existed, and
  // the reference below falls back to the six characters the screen printed before them.
  orderNumber?: string | null;
  status: string;
  // The route can answer without a total; the cell shows the dash rather than zero.
  total: number | null;
  paymentMethod?: string | null;
  refundStatus?: string | null;
  // What a refund committed, in minor units. A cap, and it carries reservations: a case
  // decision writes its amount here before anything is paid, so a positive figure is not
  // money that came back.
  refundedMinor?: number | null;
  // Money that actually moved. Two writers: `settledMarkerFor` sets or increments it when money
  // moves, and `lowerSettledMarkerForFailedRefund` takes a failed refund's own amount back off it.
  // It is the column the classification below reads, and `refundedMinor` above is not: that one
  // counts what a decision committed, before anything is paid.
  refundSettledMinor?: number | null;
  // An amount the order says is owed back. A refund on the record with no committed figure, which
  // is the shape the server's own predicate counts and this screen did not (row five).
  refundOwedMinor?: number | null;
  /**
   * The clear route's own refusal for this row, decided by the server from the row alone
   * (`recordRefusalForQueue`, order-service reconciliation-money.ts). The screen prints this
   * instead of composing one: the two computations drifted - on a legacy row this cell printed the
   * raw `refundOwedMinor` while the route refused on the netted debt, one row and two figures
   * (row 2233). `null` means the record raises no refusal; the provider questions are answered at
   * the clear, which is the only place that can afford to ask.
   */
  recordRefusal?: { code: string; sentence: string } | null;
  needsReconciliationAt: string;
  reconciliationReason?: string | null;
  // Row 1189. Which of the four facts the stamp is, written with it. Absent on rows stamped
  // before it existed, and the sentence below is then what decides - the predicates take the
  // row so both are read in one place.
  reconciliationKind?: string | null;
  // The order's case that a refund would be decided on, or absent when it has none. The sentence
  // below named a case on every row until this column was read: a cancelled order under a dispute
  // has no case, so the sentence sent a person to a panel that is not there for that order.
  openCaseId?: string | null;
  createdAt: string;
  user?: { id: string; name: string } | null;
  shop?: { id: string; name: string } | null;
};

// The same figure the buyer saw, printed the way the rest of the site prints it.
// This screen used to format with en-EG and the currency style, which puts the code
// first ("EGP 487.00"), while the order page prints "487.00 EGP" - two spellings of
// one number on the screen where an admin decides whether they match.
// No coercion to zero: a total that is missing or unreadable prints the dash that
// formatEgp already returns for it. "0.00 EGP" on this screen would read as an order
// that charged nothing, which is a claim about the buyer's money rather than a blank.
const money = (value: number | null | undefined) => formatEgp(value);

// One sentence for the cap, used by the refusal the submit raises and by the line that warns
// before the click. Two copies would drift; the frame that found this saw the submitted one
// land in the same slot the live one had left empty.
const overCapSentence = (charged: string) =>
  `That is more than the order charged (${charged}), so it cannot be this order's loss. Nothing was sent.`;

// The cap is a comparison against the order's total, and a total that cannot be priced makes that
// comparison false for every figure - so the "more than this order can hold" refusal would be skipped
// on a row nobody can check, and the figure would be sent. Said in the same voice as the cap refusal,
// because it is the same refusal: this figure cannot be checked against this order.
const unpriceableTotalSentence =
  "This order's total cannot be read, so there is no cap to check the figure against. Nothing was sent; the order's total has to be fixed first.";

// What the money was paid with, in words. The column printed the stored value, so
// a row read "card" beside "EGP 487.00" - one of those two is a database value and
// the operator reading the row should not have to know which. "Cash on Delivery"
// is what checkout writes, "cash" is the id the cart panel offers, and a hand edit
// can say COD; all three are the same method.
const methodLabel = (method?: string | null) => {
  // "Not recorded", not a dash and never a guess: an unrecorded rail is a fact this column
  // has to say out loud, because the row it sits on is where someone decides what money
  // moved. A dash reads as "no method", and a default of "Card" would read as a card payment
  // nobody recorded.
  if (!method) return "Not recorded";
  const lower = method.toLowerCase();
  if (lower === "cash" || isCashOnDelivery(method)) return "Cash on delivery";
  if (lower === "card" || lower === "stripe" || lower === "credit card") return "Card";
  return method;
};

// Nearly every row carries the same sentence, so it belongs in the header copy and
// not in a column of its own. A row shows its reason only when it says something
// the header does not.
const ownReason = (row: ReconciliationQueueRow) => {
  const trimmed = (row.reconciliationReason ?? "").trim();
  if (!trimmed) return "";
  // The lost-claim sentence runs to 205 characters, which is thirteen lines in a
  // cell about 106px wide. It is the reason the row's action exists, so the row
  // says a short label beside that control and carries the whole sentence on it,
  // rather than trading a scannable column for a complete sentence.
  if (isLostClaimReconciliation(row)) return "";
  // The completion-refused sentence is said once, in the action cell, for the same
  // reason: it is why the row's action exists, and a second copy in a 106px column is
  // the sliver the lost-claim row already stopped printing.
  if (isCompletionRefusedReconciliation(row)) return "";
  // The third family is suppressed by its kind rather than by its words, for the same
  // reason the other two are: the sentence is history and can be edited, and a row
  // that still means a payment landed on it should not fill the column with a
  // paragraph because someone changed a word. A row whose sentence is not one of
  // ours still prints it, because that sentence is the only thing it has to say.
  if (isStrandedPaymentReconciliation(row)) return "";
  // Row 1193. The two expiry sentences are said once, in the action cell where the control
  // would have been, and they run 155 to 160 characters - thirteen lines and 208px tall in the
  // 144px column at 1280 and the 106px column at 1024, beside a cell saying the same thing in
  // other words. Suppressing the copy here took the two tallest rows in the queue to the two
  // shortest. The row still says what it is waiting for; it says it once, where the person
  // looks for the button.
  if (isPaymentUnconfirmedAtExpiry(row) || isProviderUnreachableAtExpiry(row)) return "";
  return trimmed;
};

// How long the order has been waiting. The queue is oldest first, so this is the
// number that says which row to look at next.
// One family across the column, largest unit first, and the reader never has to
// divide: "45 m", "7 h", "2 d 11 h", and "8 d" once the days are all that matter.
// It used to mix "7 h" with "2 days".
const waitingFor = (stamp: string) => {
  const ms = Date.now() - new Date(stamp).getTime();
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)} m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  if (days >= 7) return `${days} d`;
  const rest = hours - days * 24;
  return rest === 0 ? `${days} d` : `${days} d ${rest} h`;
};

// How long a row has been waiting decides how loud it is: the queue is oldest
// first, so the darker rows are the next ones to look at.
const isOldest = (stamp: string) => Date.now() - new Date(stamp).getTime() >= 48 * 3_600_000;

// The money, so the row offers what the clear route will actually do with it.
// A hand refund in the payment provider writes no status here, so the route asks
// the provider too; the screen only knows what the order itself records, and a
// row that looks untouched here can still come back closed as refunded.
//
// The states come from REFUND_DECIDED_STATES rather than a list written here. This
// screen used to carry its own copy, four states long, written for the refunds the
// clear route itself writes; it never learned "disputed", which the chargeback
// handler writes on the same money, so an order under chargeback drew "Complete
// order" - the control the clear route refuses under a dispute.
// An absent total is not zero. `Number(total ?? 0)` made it 0, and 0 is finite, so a row with no
// total walked past the "cannot be read" refusal and reached the cap comparison with a cap of
// zero: the operator's figure was refused with a sentence naming a total the row does not have,
// and no loss could be recorded on that row at all. Absence and an unreadable value both come back
// as NaN, which is what that guard is for.
const orderTotalMinor = (total?: number | null) =>
  total === undefined || total === null ? Number.NaN : Math.round(Number(total) * 100);
// "committed" is the shape this screen used to answer with the wrong arm: a refund a decision
// promised, with no money settled. It read as "full" when the promise was the whole order - which
// offered "Close as refunded" and a note saying the money had already gone back - and as "partial"
// otherwise, which said the money came back in part. Both sentences were about money that never
// moved. It gets its own answer now, with no control at all, because the one thing this screen
// must not do is close an order as Cancelled on a reservation.
const rowMoney = (
  row: ReconciliationQueueRow
): "none" | "full" | "partial" | "committed" | "onRecord" | "unknown" => {
  const total = orderTotalMinor(row.total);
  // A column that did not arrive is not a column that reads zero. The queue selects both of
  // these, so a row the server sent carries them - `null` for "no refund", which is a figure and
  // reads as none - and an absent one means the response did not carry it: an older order-service,
  // a proxy that dropped a field, a shape this screen has not seen.
  //
  // It matters on one arm only, and that is why the test sits at the end rather than the top: a
  // decided status already withholds the completion and says the amount is not recorded, so that
  // row keeps the truer answer. The arm this changes is "none", which offers the completion - and
  // an admin closing an order on a refund figure that never arrived is a money decision made on an
  // absence.
  const figuresArrived = row.refundSettledMinor !== undefined && row.refundedMinor !== undefined;
  // Money that moved, not the cap: the cap counts a decision's promise from the moment it is
  // made, and it carries reservations as well as refunds. The settled figure is the one the
  // seller's card, netRevenueOf and the refund queue all price a row from.
  const settled = Number(row.refundSettledMinor ?? 0);
  const committed = Number(row.refundedMinor ?? 0);
  const owed = Number(row.refundOwedMinor ?? 0);
  const status = String(row.refundStatus ?? "");
  if (settled > 0) {
    if (total > 0 && settled < total) return "partial";
    // No total to compare against: the route refuses rather than guess.
    return total > 0 ? "full" : "onRecord";
  }
  if (committed > 0) return "committed";
  // Through the one normaliser, and the reason this arm is safe to type: the same membership test
  // the server's `hasRefundOnRecord` asks, so a padded row reads the same on both sides.
  if (isRefundState(status, REFUND_DECIDED_STATES)) return "onRecord";
  // An amount owed back is a refund on the record even with no committed figure, and the server's
  // own predicate reads it that way (hasRefundOnRecord, refund-on-record.ts:26-38). It is answered
  // before the arm below because it is a figure the row carries, while that arm answers the absence
  // of every figure: a row that is both owed-back and unread gets this one, and the label that is
  // true of it, "Refund on record", rather than an unknown.
  if (owed > 0) return "onRecord";
  // The last arm, and the only one the absence changes: with no figure and nothing on the row
  // saying a refund exists, this screen cannot tell a clean order from one whose figures it never
  // received - so it says so instead of offering the completion.
  return figuresArrived ? "none" : "unknown";
};

// Whether a dispute, not a refund, is what holds this row's close. The chargeback
// handler writes "disputed" on the order and the bank is pulling the money back.
const isDisputed = (row: ReconciliationQueueRow) => String(row.refundStatus ?? "") === "disputed";

// What the cell says, and why a close is refused, in the terms of the row it is
// on. Four of the states mean a refund whose amount this screen does not know, so
// the cell can say a refund is on record and the fix a reader infers is to record
// the amount. A dispute is neither: no refund has been recorded, so the cell says
// "Under dispute", and the sentence names the dispute rather than sending the
// operator after an amount that would change nothing.
const onRecordLabel = (row: ReconciliationQueueRow) =>
  isDisputed(row) ? "Under dispute" : "Refund on record";
// What a row whose refund figures did not arrive says, and why it gets no control. The completion
// is withheld rather than offered on a zero: "nothing went back" is a claim this screen cannot make
// about a row it could not read, and the action it authorises records money as returned.
// The total is the other figure this screen can be handed without. The queue reads it raw
// (orders.ts:6876-6881) so one row holding no total cannot take the page down, and the amount cell
// keeps its dash for that row rather than printing prose inside a number - so the row says it here,
// in the same shape as the absence above. One page, one way of saying a figure could not be read.
//
// Which one a row shows when it carries both: the refund-figures line, because that absence blocks
// every action on the row while this one only blocks the actions that check a figure against the
// order's total. Two lines saying different halves of the same "we could not read this" would leave
// the operator to work out which is the larger fact.
const TOTAL_NOT_READ_LABEL = "Order total not read";
const TOTAL_NOT_READ_SENTENCE =
  "This order's total did not arrive with the row, so this screen cannot price it or check a chargeback loss against it. The refund figures are read; the total is the one figure missing, and the order's total has to be fixed before a loss can be recorded on it.";

const totalNotRead = (row: ReconciliationQueueRow): boolean =>
  row.total === undefined || row.total === null;

const UNKNOWN_FIGURES_LABEL = "Refund figures not read";
const UNKNOWN_FIGURES_SENTENCE =
  "This order's refund figures did not arrive with the row, so this screen cannot tell whether money went back. Completing or closing on that would record money as returned that nothing here can see. Reload the row; the order page is where the refund itself is read.";

// What a row with a commitment and no money settled says. It names the figure, because the
// column beside it prints the order's total and not the refund, and it says what a close would
// claim rather than what the admin may do - the control is not here, and the order page is where
// the refund is settled.
//
// Only called from the "committed" arm, which rowMoney reaches only when the settled figure is
// zero, so there is no partially settled variant of this sentence: a commitment with money
// against it is classified "partial" and gets that arm's words. A branch here for settled > 0
// would be copy nothing can print.
const committedRefusal = (row: ReconciliationQueueRow) => {
  const committed = Number(row.refundedMinor ?? 0);
  // The last clause is the door. The two sentences before it say only what cannot be done
  // here, and a row that refuses three times and names no next step is the dead end this
  // screen's other arms already avoid by ending on what their control does.
  //
  // The route named is the order page's case panel: a refund is decided and recorded there,
  // through the case's own decision and `POST /order/cases/:id/settle-refund`, which is the
  // only hand-payout route an admin has. It is said as where the money is recorded rather
  // than "settle it there", because a row can reach this arm with the money already back
  // (a provider refund that raised the commitment and never wrote the settled marker) and on
  // that shape the panel correctly says nothing is owed - a sentence promising a payout there
  // would be the same lie one layer down.
  // Where the money is recorded depends on what this order has. A case is a refund's home when
  // there is one; a cancelled order under a chargeback has none, and on that shape the case sentence
  // sent a person to a panel that does not exist for the order - the circle the row was filed on.
  //
  // Having no case is only half of it. The clear action completes a stamped order through a claim
  // that matches the statuses the writer stamps in and nothing else, and a cancelled order is in
  // neither: the action this sentence used to name refuses that row rather than closing it - the
  // row's own complaint, one layer down. So the sentence says what is true of it: the queue cannot
  // close it, and a person has to decide it.
  const status = String(row.status ?? "").trim();
  const where = row.openCaseId
    ? "The case on the order page is where a refund is decided and recorded."
    : clearActionCompletes(row)
      ? "This order has no case, so there is nothing on the order page to decide it: the clear action here closes the row and records what the payment provider shows."
      : `This order has no case, so there is nothing on the order page to decide it, and the clear action does not take it either: that action completes a stamped order only while it is still waiting to be paid or abandoned before payment, and this one is ${status || "in no status"}. The queue cannot close this row, so it needs a person.`;
  return `A refund of ${money(committed / 100)} is committed on this order and none of it has settled. Closing from this screen would record money as returned that has not moved, so the control is not offered here. ${where}`;
};
// The refusal line under a record-level row is the clear route's own sentence, carried on the row
// (`recordRefusal`). It used to be four arms composed here from the row's columns, and the second
// computation is what let the screen and the route disagree about one fact - see the row's own
// comment in the type above, and row 2233.
//
// The row's own stamped reason does not suppress this sentence, and that is a decision rather than
// an oversight: the two are not the same statement - the reason says what is absent, the sentence
// says what it costs in figures - and a person acting on the row needs the figures. A duplication
// four lines apart is a smaller harm than a missing number.
const CONSEQUENCE = "A close is refused until the whole order is back.";

// What a lost-claim row says about itself, as one paragraph.
//
// The stamped reason (`LOST_CLAIM_RECONCILIATION_REASON`) is what is written on the
// order, and it stays that; this is the row's own sentence. The row used to print the
// stamp and then, under the Complete order button, a second paragraph explaining what
// completing does - two blocks of grey text, fifteen lines in a 242px column, with the
// button in the middle of them. The facts are the same five, in one place: the payment
// was captured; nothing was completed and nothing refunded; a person decides whether to
// complete or refund; completing asks the provider first and can close the order as
// Cancelled instead; and the provider may have already paid the buyer back. The opening
// clause is gone because the label above already says the completion did not go through.
const LOST_CLAIM_ROW_SENTENCE =
  "Payment captured. Nothing was completed and nothing refunded. A person decides: complete " +
  "or refund. Completing asks the provider first and can close the order as Cancelled " +
  "instead. The provider may have already paid the buyer back.";

// The date in the row, so an admin on the phone can say "the order from
// 2 December, e0f001" and paste the id from the copy control.
// Whether the row offers the lost-chargeback control, from the one definition the
// route uses. A row whose refund is still marked pending is the case this screen
// cannot answer - whether that money is still moving is at the payment provider - so
// the control is offered and the route asks, rather than a refusal that no control
// can move (row 1102).
const offersChargebackClose = (row: ReconciliationQueueRow) => {
  const close = lostChargebackCloseable(row);
  // The beside-refund answer is a control too: the route records the bank's loss and keeps the
  // refund, and a route with no control is work nobody can reach.
  return close.ok || close.needsProviderCheck === true || close.besideRefund === true;
};

const chargebackCloseKeepsRefund = (row: ReconciliationQueueRow) => {
  const close = lostChargebackCloseable(row);
  return close.ok === false && close.besideRefund === true;
};

const chargebackCloseAsksProvider = (row: ReconciliationQueueRow) => {
  const close = lostChargebackCloseable(row);
  return close.ok === false && close.needsProviderCheck === true;
};

const orderDate = (stamp: string) => {
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" }).format(date);
};

/**
 * What the footer says about how many requests are waiting - and, when the read has not answered,
 * that it has not answered.
 *
 * The footer printed `{total} orders waiting` unconditionally, and `total` starts at zero, so a read
 * that had not answered yet said two things about the same query: "Reading the queue..." in the table
 * and "0 orders waiting" underneath it. On a paused read - a fetch that never resolves - that is the
 * only thing the operator sees, and it says the queue is empty when nothing has answered.
 *
 * The predicate is the one the admin users page uses: `readStateHasAnswer` is true only for a read
 * that settled, empty or not. A paused read gets a sentence that says the queue has not been read,
 * and an answered empty queue still says zero - which is the half a guard that simply hides the
 * footer would have broken.
 */
export const queueCountSentence = (state: ReadState, total: number, skipped: number): string => {
  if (readStateHasAnswer(state)) {
    return `${total} order${total === 1 ? "" : "s"} waiting${
      skipped > 0 ? ` \u00b7 ${skipped} on this page skipped` : ""
    }`;
  }
  return readStateIsWaiting(state)
    ? "The queue has not been read yet, so there is no count to show. Nothing here says the queue is empty."
    : "The queue could not be read, so there is no count to show. Nothing here says the queue is empty.";
};

const ReconciliationQueuePage = () => {
  // Clearing a stamp and closing a chargeback both move money, so the server refuses either
  // without a code entered in the last fifteen minutes. This is the same prompt the withdrawals
  // and refunds screens use, so the console asks for a code in one way rather than four.
  const stepUp = useAdminStepUp();
  const [rows, setRows] = useState<ReconciliationQueueRow[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  // How many of this page's stamped orders the route could not render, and which ones. The route
  // answers both; without them the screen shows a short page and no reason for the gap, which is
  // the state this queue exists to stop being quiet about.
  const [skipped, setSkipped] = useState(0);
  const [skippedIds, setSkippedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  // Whether a read has ever answered. A queue that answered with no rows is a fact; a read that has
  // not landed is not, and the two look identical in `rows`.
  const [answered, setAnswered] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [clearing, setClearing] = useState("");
  // A refused clear is not a failed read: the rows are on screen and still good,
  // so it gets its own line instead of blanking the table.
  const [clearError, setClearError] = useState("");
  // Which row's id was just copied, so the control says so instead of nothing.
  const [copied, setCopied] = useState("");
  // Row 1077. The loss is the one action here that nothing can undo - a refund cannot be
  // reversed at the provider, and neither can this - so the figure is read back on screen
  // beside the order and the shop it belongs to, and it stays editable until the confirm.
  // The two window.prompt dialogs this replaces asked the same two questions one at a
  // time, with neither the order nor the shop in front of the person typing the amount.
  const [chargeback, setChargeback] = useState<{
    row: ReconciliationQueueRow;
    amount: string;
    reason: string;
  } | null>(null);
  // A refused figure is not a refused read: the panel stays open with what was typed, so
  // the correction happens in the field rather than by starting the action again.
  const [chargebackError, setChargebackError] = useState("");

  const load = useCallback(async (wantedPage: number) => {
    setLoading(true);
    setError("");
    try {
      const res = await axiosInstance.get(
        `/order/api/admin-reconciliation-queue?page=${wantedPage}&limit=${PAGE_SIZE}`,
        { requestOptions: { quiet: true } }
      );
      setRows(Array.isArray(res.data?.orders) ? res.data.orders : []);
      setAnswered(true);
      setTotal(Number(res.data?.total ?? 0));
      // A route that does not answer the field prints nothing rather than a made-up zero, so the
      // count is read as absent unless it is a number.
      const skippedCount = Number(res.data?.skipped ?? 0);
      setSkipped(Number.isFinite(skippedCount) && skippedCount > 0 ? skippedCount : 0);
      setSkippedIds(
        Array.isArray(res.data?.skippedOrderIds) ? res.data.skippedOrderIds.map(String) : []
      );
      const pages = Math.max(1, Number(res.data?.totalPages ?? 1));
      setTotalPages(pages);
      clampPage(wantedPage, pages, setPage);
    } catch (err: any) {
      // A failed read must not read as "nothing needs a decision".
      setRows([]);
      setTotal(0);
      setSkipped(0);
      setSkippedIds([]);
      setError(
        err?.response?.data?.message ||
          "The reconciliation queue could not be read. Try again before telling anyone it is clear."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(page);
  }, [load, page]);

  // The clear is the decision itself, so it asks for the reason the route
  // records against the order. Cancelling the prompt cancels the clear.
  const clear = async (row: ReconciliationQueueRow, kind: "complete" | "close" = "complete") => {
    const reason = window.prompt(
      kind === "close"
        ? `Why is order ${orderReferenceOf(row)} being closed as refunded?\n\nThe money has already gone back, so this closes the order as Cancelled instead of completing it. The reason is recorded on the order.`
        : `Why is order ${orderReferenceOf(row)} being completed?\n\nThis is recorded on the order and shown to whoever reads it next. The units are checked again before anything is completed.`
    );
    if (reason === null) return;
    if (!reason.trim()) {
      setClearError("A reason is required: the route records it against the order.");
      return;
    }
    setClearing(row.id);
    setClearError("");
    setNotice("");
    let recorded = false;
    try {
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(
          `/order/api/admin-clear-reconciliation/${row.id}`,
          { reason: reason.trim() },
          { requestOptions: { quiet: true } }
        )
      );
      setNotice(
        res.data?.message ||
          (kind === "close"
            ? "The order was closed as refunded and the reconciliation stamp cleared."
            : "Order completed and the reconciliation stamp cleared.")
      );
      recorded = true;
    } catch (err: any) {
      // The 409s are the useful answers here - units still gone, the order moved
      // on, no buyer recorded, no stamp left - so the route's own words are what
      // the operator sees. With no response at all there are no words to show, and
      // this write may have committed with the reply lost, so the fallback cannot
      // say nothing was changed.
      setClearError(err?.response?.data?.message || CONFIRM_UNKNOWN_MESSAGE);
    } finally {
      setClearing("");
    }
    // Outside the write's try on purpose. The refresh used to sit inside it, so a load that failed
    // after a successful close landed in the same catch and reported an unrecorded write over a
    // change that had happened. Two honest states: the write is not in doubt here, the list is.
    // `load` reports its own failure on the page's error line, so a refresh that fails here says the
    // list could not be read - it does not fall back into the write's catch and deny the write.
    if (recorded) await load(page);
  };

  // The third outcome: the chargeback was lost, so the money is the bank's and there
  // is nothing to complete and nothing to refund. The figure the route records is
  // what the bank took, which this screen cannot know, so it asks for it in EGP -
  // the unit the operator reads in the provider - and refuses to send anything
  // that is not a number above zero, or one larger than the order charged.
  const openChargeback = (row: ReconciliationQueueRow) => {
    setChargebackError("");
    setClearError("");
    setNotice("");
    setChargeback({ row, amount: "", reason: "" });
  };

  // Cancelling sends nothing: the panel is the only place this action can be confirmed,
  // so closing it is the whole of the undo.
  const cancelChargeback = () => {
    setChargebackError("");
    setChargeback(null);
  };

  // What the echo says, and what is announced once the typing settles. Both read the same
  // parse and the same cap check the submit uses, so neither can describe a different outcome.
  //
  // What it says about the figure changed: it used to promise "this figure is what will be recorded"
  // over the number the operator typed, and the row records the SHOP'S LOSS - the smaller of the bank's
  // figure and what the shop earned on the order. On the order this was found on that was 380.00 typed
  // and 28.31 recorded, on the one action this panel says cannot be undone. The sentence now names the
  // typed figure as the bank's and says what the press writes, through the copy module the order's own
  // note and the queue's sentence already come from.
  const amountSentence = (() => {
    if (!chargeback) return "";
    const parsed = chargebackAmountOf(chargeback.amount);
    if (!parsed.ok) return "Nothing recorded yet: type the amount the bank took.";
    const capMinor = orderTotalMinor(chargeback.row.total);
    if (!Number.isFinite(capMinor)) return unpriceableTotalSentence;
    if (parsed.minor > capMinor) {
      // The same sentence the submit raises, said while the operator is still typing. The order
      // is already named in the cell above, so this line says what it is for: the figure that
      // will be recorded.
      return overCapSentence(money(chargeback.row.total));
    }
    return chargebackPanelAmountSentence(parsed.recorded);
  })();
  // What the queue still owes on this row, by the arithmetic the route prices the reduction against:
  // the cap less what has gone back, and zero on a refunded or disputed row. A screen comparing the
  // raw cap would offer the reduction on rows the route refuses, which is the shape that makes a
  // control look broken.
  const queuedMinor = chargeback ? refundStillOwedMinor(chargeback.row as any) : 0;
  const parsedAmount = chargeback ? chargebackAmountOf(chargeback.amount) : null;
  // The close's own refusal, said before the click rather than after it: a loss recorded on a row
  // whose queued refund is larger cancels the whole refund and leaves the remainder owed to the
  // buyer with nothing on the order saying so. So the loss button waits until the two figures agree,
  // and the reduction is offered beside it.
  // A refund a case owns is priced from the case's own decision, not from this order's cap: the case
  // hand refund is priced from `decisionMinor`, the order-level settle route refuses a `manual_pending`
  // row outright, and the close releases the reservation at what this order still owes - so a
  // reduction here would move the release and leave the decision amount recorded as refunded money
  // that never went back. The path that works on that arm is the case's: reopen it and decide the
  // smaller figure, which nulls the queued refund and writes the new one.
  // The route's own predicate, imported rather than restated: the panel offers the control on exactly
  // the rows the route will act on, and the sentence below says where the figure IS decided on the
  // rows it will not. Two surfaces spelling the same state two ways is the defect this replaces.
  const reducible = Boolean(chargeback && refundReducibleByOperator(chargeback.row as any));
  const belowWhatIsOwed = Boolean(
    parsedAmount?.ok && parsedAmount.minor > 0 && parsedAmount.minor < queuedMinor
  );
  const offersReduction = Boolean(chargeback && reducible && belowWhatIsOwed);
  // The arm this screen cannot reduce gets a different sentence, not a suppressed one. It is read
  // from the STATUS and not from the figure, because it exists to explain why the reduction is
  // absent: a person who has typed nothing is exactly the person who needs to read it, and on a
  // disputed row the queued figure is zero by the sweep's own arithmetic, so a condition that also
  // asked for a typed figure below it could never be true there. The three states below are the ones
  // the sentence names - a refund a case holds, and the two that have to be read at the bank or the
  // provider first.
  const refundStatusOf = String(chargeback?.row?.refundStatus ?? "").trim().toLowerCase();
  const caseOwnsRefund = refundStatusOf === "manual_pending";
  const armExplainsWhy = Boolean(
    chargeback &&
      !reducible &&
      (caseOwnsRefund || refundStatusOf === "disputed" || refundStatusOf === "unverified"),
  );

  const [announcedAmount, setAnnouncedAmount] = useState("");
  useEffect(() => {
    if (!amountSentence) {
      setAnnouncedAmount("");
      return;
    }
    const settled = setTimeout(() => setAnnouncedAmount(amountSentence), 500);
    return () => clearTimeout(settled);
  }, [amountSentence]);

  const recordChargebackLoss = async () => {
    if (!chargeback) return;
    // The button carries `aria-disabled` so it stays reachable, which means the refusal has to be
    // here as well as on the attribute: a control that is reachable and does nothing is worse than one
    // that is out of the tab order.
    if (offersReduction) {
      setChargebackError(
        "The queued refund is larger than the bank's figure. Bring the refund down first; the sweep pays the reduced figure, and you record the loss once it has been paid."
      );
      return;
    }
    const row = chargeback.row;
    // The shape is strict and it is stated, rather than cleaned up: this used to strip commas
    // and round to the nearest piastre, so "1,2,3" recorded 123 and "487.999" recorded 488.00 -
    // the operator's figure became a different one, in whichever direction the rounding fell,
    // with nothing on screen saying so. On the one action here that nothing can undo, the
    // operator's figure and the recorded figure have to be the same figure.
    const parsed = chargebackAmountOf(chargeback.amount);
    if (!parsed.ok) {
      setChargebackError(parsed.reason);
      return;
    }
    const amountMinor = parsed.minor;
    const capMinor = orderTotalMinor(row.total);
    if (!Number.isFinite(capMinor)) {
      setChargebackError(unpriceableTotalSentence);
      return;
    }
    if (amountMinor > capMinor) {
      setChargebackError(overCapSentence(money(row.total)));
      return;
    }
    if (!chargeback.reason.trim()) {
      setChargebackError("A reason is required: the route records it against the order.");
      return;
    }
    const reason = chargeback.reason.trim();
    setClearing(row.id);
    let recorded = false;
    setChargebackError("");
    setClearError("");
    setNotice("");
    try {
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(
          `/order/api/admin-close-lost-chargeback/${row.id}`,
          { amountMinor, reason },
          { requestOptions: { quiet: true } }
        )
      );
      // The route's own words, because on a row whose refund was still pending they are
      // the only record the operator sees of the refund this action cancelled. The
      // fallback reads the same fact off the response instead of assuming the quiet path.
      setNotice(
        res.data?.message ||
          (res.data?.refundAbandoned
            ? `The chargeback loss was recorded on the order and the queued refund of ${money(
                Number(res.data.refundAbandoned.amountMinor) / 100
              )} was cancelled.`
            : "The chargeback loss was recorded on the order and the reconciliation stamp cleared.")
      );
      setChargeback(null);
      recorded = true;
    } catch (err: any) {
      // The panel stays open on a refusal, with the figure still in the field: the
      // route's own words say what it refused, so the person can correct that rather
      // than retyping the whole thing. With no response there are no words, and this
      // write may have committed with the reply lost.
      setChargebackError(err?.response?.data?.message || CONFIRM_UNKNOWN_MESSAGE);
    } finally {
      setClearing("");
    }
    // Same split as the clear above, for the same reason: a failed refresh after a recorded loss is
    // a refresh failure, not an unrecorded write.
    if (recorded) await load(page);
  };

  // The step before the close on a row whose queued refund is larger than the bank's figure. It
  // writes one column - the figure the sweep will pay - and stops: recording a loss kills the
  // refund's payer, so the refund has to come down before anything records the loss, and the person
  // closes the row afterwards on the close's own action.
  const reduceRefundToTheBankFigure = async () => {
    if (!chargeback) return;
    const row = chargeback.row;
    const parsed = chargebackAmountOf(chargeback.amount);
    if (!parsed.ok) {
      setChargebackError(parsed.reason);
      return;
    }
    if (!chargeback.reason.trim()) {
      setChargebackError("A reason is required: the route records it against the order.");
      return;
    }
    setClearing(row.id);
    setChargebackError("");
    setClearError("");
    setNotice("");
    let reduced = false;
    try {
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(
          `/order/api/admin-reduce-refund-to-bank-figure/${row.id}`,
          { amountMinor: parsed.minor, reason: chargeback.reason.trim() },
          { requestOptions: { quiet: true } }
        )
      );
      setNotice(
        res.data?.message ||
          "The queued refund was brought down to the bank's figure. The sweep pays it on its own rules; record the loss once it has been paid."
      );
      setChargeback(null);
      reduced = true;
    } catch (err: any) {
      // The panel stays open with the figure in the field, so the route's own words can be answered
      // rather than the whole thing retyped.
      setChargebackError(err?.response?.data?.message || CONFIRM_UNKNOWN_MESSAGE);
    } finally {
      setClearing("");
    }
    if (reduced) await load(page);
  };

  // The id is what an admin needs to paste into another system; six characters is
  // what they need to read off a screen.
  const copyId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopied(id);
      window.setTimeout(() => setCopied(""), 1500);
    } catch {
      setClearError("The order id could not be copied. Select it from the address bar after opening the order.");
    }
  };

  // The pager and the total, in both shapes of the screen. A page whose every row was skipped used
  // to render the empty sentence and nothing else, which left an operator on page one of several
  // with no way to reach the rows behind it - the rows are stamped, the page is short, and the
  // control that walks to the next one has to stay.
  // The read, in the shared vocabulary. The page holds rows and a total rather than a react-query
  // result, so the reading is built from the two flags it does hold - and data present wins, so a
  // refetch does not blank a count that is already on screen.
  const readState: ReadState = readStateOf(
    {
      data: answered ? rows : undefined,
      isPending: loading,
      isLoading: loading,
      isError: Boolean(error),
      fetchStatus: loading ? "fetching" : "idle",
    },
    (data) => Array.isArray(data) && data.length === 0,
  );

  const queueFooter = (
    <div className="mt-4 flex items-center justify-between text-sm text-gray-600 max-[899px]:flex-col max-[899px]:items-start max-[899px]:gap-2">
      <span>{queueCountSentence(readState, total, skipped)}</span>
      {readStateHasAnswer(readState) ? (
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => setPage((p) => Math.max(1, p - 1))}
          disabled={page <= 1}
          className="inline-flex items-center gap-1 rounded-lg border border-gray-200 px-3 py-1.5 disabled:opacity-50"
        >
          <ChevronLeft size={16} /> Previous
        </button>
        <span>
          Page {page} of {totalPages}
        </span>
        <button
          onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
          disabled={page >= totalPages}
          className="inline-flex items-center gap-1 rounded-lg border border-gray-200 px-3 py-1.5 disabled:opacity-50"
        >
          Next <ChevronRight size={16} />
        </button>
      </div>
      ) : null}
    </div>
  );

  return (
    <div className="p-6">
      <div className="flex items-start justify-between gap-4 max-[899px]:flex-col max-[899px]:items-start">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Orders needing reconciliation</h1>
          <p className="mt-1 text-sm text-gray-600 max-w-3xl">
            A payment landed on these orders after their stock had been released, so they were
            never completed and nothing automatic will touch them. Complete one when its units are
            available again. There is no refund action on this screen: if the money has to go back,
            refund it in the payment provider first. A row whose money has gone back in full can be
            closed here as Cancelled, with the refund left on its record; a refund that came back in
            part leaves the order open, because closing it would say the buyer got all of it back. A
            row whose payment lost a chargeback is closed by recording what the bank took: that is a
            record of the loss, and it leaves the order's status, its stock and its refunded amount
            alone.
          </p>
        </div>
        <button
          onClick={() => void load(page)}
          className="inline-flex items-center gap-2 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
        >
          <RefreshCw size={16} /> Refresh
        </button>
      </div>

      {notice && (
        <div className="mt-4 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
          {notice}
        </div>
      )}
      {clearError && (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {clearError}
        </div>
      )}

      {/* A page the route could not fully render says so, with the orders it could not show.
          The count alone would be a number with nothing behind it: the ids are what someone
          repairs the rows from, and they are only in the log otherwise. */}
      {/* The notice. The container and the region are rendered unconditionally - not behind the
          read's `loading` gate - because a region that mounts together with the text it announces
          is the case screen readers are least reliable about: the page reads before paint, and a
          region that arrives with its sentence has nothing to announce into. Only the text is
          gated. The role sits on the sentence rather than on the container, so the announcement is
          the sentence and not the sentence plus twenty handles, which is the pattern
          CaseRefundPanel.tsx already uses in seven places. */}
      <div
        className={
          // The box is styled only when it has something to say: `skipped` is written when a read
          // resolves, so gating the class on it alone painted an amber stripe with no text for the
          // length of a page change out of a skipped page. The region is in the tree early; the box
          // is not styled early.
          skipped > 0 && !loading && !error
            ? "mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
            : ""
        }
      >
        <p role="status">
          {!loading && !error && skipped > 0
            ? `${
                skipped === 1
                  ? "1 order on this page was skipped: the queue could not read enough of the row to show it. It stays stamped and stays out of the list until that is repaired."
                  : `${skipped} orders on this page were skipped: the queue could not read enough of each row to show them. They stay stamped and stay out of the list until that is repaired.`
              } Nothing has been decided or cleared.${skippedIds.length > 0 ? " The order ids are listed below." : ""}`
            : null}
        </p>
        {!loading && !error && skipped > 0 && skippedIds.length > 0 && (
          // One id per line, not one wrapped paragraph, and outside the live region so the
          // announcement is the sentence. The list carries its own accessible name, so it can be
          // reached by name instead of by arrowing the page; the sentence says the ids are below,
          // so the announcement does not send a listener looking for rows it did not read.
          // `break-all` split an id wherever the line ran out - at 390 a 24-character id is 172.8px
          // in a 244px paragraph, so every id after the first split across two lines and could not
          // be copied as the handle someone repairs the row from. `break-words` leaves each id one
          // token; the count stays in the sentence above, which is where the reviewer asked for it
          // rather than behind a summary that would hide the handles.
          <ul aria-label="Skipped order ids" className="mt-1 font-mono text-xs">
            {skippedIds.map((id) => (
              <li key={id} className="break-words">
                {id}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* An empty queue is a sentence, not a seven-column table with a pager for
          its single empty page. A page where every row was skipped is not an empty queue: the
          orders are there and stamped, so it says that instead. */}
      {!loading && !error && rows.length === 0 ? (
        <>
        {/* One notice, not two. The banner above renders on every skipped page now, so this card
            repeated it one screen lower - the frame measured 720px of notice before the footer at
            twenty skipped, and only the first of the two is a live region. The card is for a page
            with nothing skipped; a skipped page is announced once. */}
        {skipped === 0 && (
          <div className="mt-6 rounded-xl border border-gray-200 bg-white px-6 py-12 text-center text-sm text-gray-600">
            Nothing is waiting for a decision.
          </div>
        )}
        {/* The rows behind this page are still stamped and still reachable: a page that is
            entirely skipped is a short page, not the end of the queue. */}
        {skipped > 0 && queueFooter}
        </>
      ) : (
        <>
          {/* Row 1260. Above 1440 this is a table; below it, one card per row.
              The breakpoint is measured, not chosen. With the action column at its 18rem
              floor the table's own width is 1027px, and the card is the viewport less the
              280px sidebar, 112px of page padding and the 15px scrollbar - so the table first
              fits at a 1436 viewport. The breakpoint is 1440, the first round width at or
              above that, so the table is never shown on a width where four pixels are all the
              slack it has. At 1024 the card is 617px and the action's left edge began 412px
              past it, so the
              order, its money, the wait and the action - the four things that decide a row -
              were never on screen together.
              Below the breakpoint the same seven cells are laid out as one card per row: the
              id and the total on the headline, the buyer, the shop, the method and the wait on
              labelled lines, the row's own reason under the id, and the action in the card's
              footer. It is the same DOM in both shapes, so each row still holds exactly one
              control and nothing is duplicated for a screen reader; the header is the only
              thing that goes, and each line carries its label in its place. */}
          <div className="mt-6 overflow-x-auto rounded-xl border border-gray-200 bg-white max-[1439px]:overflow-visible max-[1439px]:border-0 max-[1439px]:bg-transparent">
            <table className="min-w-full text-sm max-[1439px]:block">
              <thead className="bg-gray-50 text-left text-gray-600 max-[1439px]:hidden">
                <tr>
                  <th className="px-4 py-3 font-medium">Order</th>
                  <th className="px-4 py-3 font-medium">Buyer</th>
                  <th className="px-4 py-3 font-medium">Shop</th>
                  <th className="whitespace-nowrap px-4 py-3 font-medium">Total</th>
                  <th className="px-4 py-3 font-medium">Method</th>
                  <th className="px-4 py-3 font-medium">Waiting</th>
                  {/* Row 1204. The card the table sits in is the viewport minus the
                      280px sidebar and 112px of padding, so it is 632px at 1024. The six
                      cells before this one are wider than that on their own: Buyer and
                      Shop are capped at 8rem, and Total, Method and Waiting are set not to
                      wrap, so their floors are their own text. The action was the seventh
                      cell, so at 1024 its left edge began past the card's right edge and no
                      row showed a button - a queue an operator could not act on, with the
                      sideways scroll the only way to find the control the screen exists
                      for. The action is pinned to the card's visible right edge instead, so
                      it holds its place while the data columns scroll under it. The pin
                      itself is inert where the table already fits, but two things about this
                      cell are not: the left rule and the opaque background apply at every
                      width, so from 1280 up the action column now has a vertical rule to its
                      left that it did not have before, and the background is what stops the
                      scrolling columns showing through the buttons. The column also gets a
                      floor width, because at 1024 the pinned cell is about 135px and the
                      sentence under each action wrapped to two or three words a line; 18rem
                      is the width the sentence was already capped at, so the floor states
                      what the cell needed rather than inventing a number. The header cell is
                      pinned with it, or the columns would scroll under a gap in the header. */}
                  <th className="sticky right-0 z-10 min-w-[18rem] border-l border-gray-100 bg-gray-50 px-4 py-3 font-medium">Decision</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 max-[1439px]:block max-[1439px]:divide-y-0">
                {loading && (
                  <tr className="max-[1439px]:block">
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-gray-500 max-[1439px]:block max-[1439px]:rounded-xl max-[1439px]:border max-[1439px]:border-gray-200 max-[1439px]:bg-white"
                    >
                      Reading the queue...
                    </td>
                  </tr>
                )}
                {!loading && error && (
                  <tr className="max-[1439px]:block">
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-red-600 max-[1439px]:block max-[1439px]:rounded-xl max-[1439px]:border max-[1439px]:border-gray-200 max-[1439px]:bg-white"
                    >
                      {error}
                    </td>
                  </tr>
                )}
                {!loading &&
                  !error &&
                  rows.map((row) => (
                    <tr
                      key={row.id}
                      className="max-[1439px]:mb-3 max-[1439px]:grid max-[1439px]:grid-cols-[minmax(0,1fr)_minmax(min-content,40%)] max-[899px]:grid-cols-1 max-[1439px]:gap-x-4 max-[1439px]:gap-y-1 max-[1439px]:rounded-xl max-[1439px]:border max-[1439px]:border-gray-200 max-[1439px]:bg-white max-[1439px]:p-4"
                    >
                      <td className="px-4 py-3 max-[1439px]:col-start-1 max-[1439px]:row-start-1 max-[1439px]:px-0 max-[1439px]:py-0 max-[899px]:row-auto">
                        {/* The order is the way to see what happened to the money, and the 409s
                            name the provider and the amount, so it has to be one click away. It is
                            named by its number, the same word the buyer reads on their page and
                            support searches by; the full id stays on hover and behind the copy
                            button, because the id is what the URL and the provider use. */}
                        <div className="flex items-center gap-2">
                          <Link
                            href={`/order/${row.id}`}
                            title={row.id}
                            className="font-mono text-xs text-blue-700 hover:underline"
                          >
                            {orderReferenceOf(row)}
                          </Link>
                          <button
                            onClick={() => void copyId(row.id)}
                            title={`Copy the full order id (${row.id})`}
                            aria-label={`Copy the full order id (${row.id})`}
                            className="rounded border border-gray-200 p-0.5 text-gray-400 hover:border-gray-300 hover:text-gray-700"
                          >
                            <Copy size={12} />
                          </button>
                          {copied === row.id && (
                            <span className="text-xs text-green-700">Copied</span>
                          )}
                        </div>
                        <div className="mt-0.5 whitespace-nowrap text-xs text-gray-500">
                          {orderDate(row.createdAt)}
                        </div>
                      </td>
                      {/* Row 1260. The buyer's name wraps instead of being cut off.
                          It was capped at 8rem with the tail in a title attribute, which
                          was right while the table had to live in a 632px card: the cap
                          was what made seven columns fit at all. The table now appears
                          only above 1440, and there the cap was costing the row its
                          identity - "Abdelrahm..." beside "Heliopolis L..." on the width
                          where the table is at its best, and two buyers with the same
                          first eight characters are the same buyer to the person working
                          the queue. Measured with a 27-character name and a 24-character
                          shop at a 1440 viewport: uncapped, both columns take what they
                          need, the table is 1031px inside a 1031px card, neither cell
                          clips, and the row is as tall as the action sentence already
                          made it. "No buyer" still says what it always said. */}
                      <td
                        className="min-w-[8rem] px-4 py-3 [overflow-wrap:anywhere] max-[1439px]:col-start-1 max-[1439px]:row-start-2 max-[1439px]:min-w-0 max-[1439px]:px-0 max-[1439px]:py-0 max-[1439px]:text-xs max-[1439px]:before:mr-1 max-[1439px]:before:text-gray-500 max-[1439px]:before:content-['Buyer'] max-[899px]:row-auto"
                        title={row.user?.name ?? "No buyer"}
                      >
                        {row.user?.name ?? "No buyer"}
                      </td>
                      {/* The shop's name wraps for the same reason the buyer's does; the
                          whole name is still on hover for a name that runs to five lines. */}
                      <td
                        className="min-w-[8rem] px-4 py-3 [overflow-wrap:anywhere] max-[1439px]:col-start-2 max-[1439px]:row-start-2 max-[1439px]:min-w-0 max-[1439px]:px-0 max-[1439px]:py-0 max-[1439px]:text-left max-[1439px]:text-xs max-[1439px]:before:mr-1 max-[1439px]:before:text-gray-500 max-[1439px]:before:content-['Shop'] max-[899px]:col-start-1 max-[899px]:row-auto max-[899px]:text-left"
                        title={row.shop?.name ?? ""}
                      >
                        {row.shop?.name ?? "-"}
                      </td>
                      {/* The figure is one amount, so it must not break across
                          lines: at 1280 with long buyer and shop names beside it this
                          cell had room for "12,345.67" and put "EGP" on the next line,
                          on the screen whose whole job is comparing amounts. No fixed
                          width - the cell takes what the figure needs and the columns
                          that wrap give up the difference. */}
                      <td className="whitespace-nowrap px-4 py-3 max-[1439px]:col-start-2 max-[1439px]:row-start-1 max-[1439px]:px-0 max-[1439px]:py-0 max-[1439px]:text-right max-[1439px]:text-base max-[1439px]:font-semibold max-[1439px]:text-gray-900 max-[899px]:col-start-1 max-[899px]:row-auto max-[899px]:text-left">
                        {money(row.total)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 max-[1439px]:col-start-1 max-[1439px]:row-start-3 max-[1439px]:whitespace-normal max-[1439px]:px-0 max-[1439px]:py-0 max-[1439px]:text-xs max-[1439px]:before:mr-1 max-[1439px]:before:text-gray-500 max-[1439px]:before:content-['Method'] max-[899px]:row-auto">
                        {methodLabel(row.paymentMethod)}
                      </td>
                      {/* One line per value, digits lined up down the column: "5 d
                          20 h" wrapped and left a lone "h" on three rows when the
                          column kept its old width. */}
                      <td
                        className={`whitespace-nowrap px-4 py-3 font-medium tabular-nums max-[1439px]:col-start-2 max-[1439px]:row-start-3 max-[1439px]:px-0 max-[1439px]:py-0 max-[1439px]:text-right max-[1439px]:before:mr-1 max-[1439px]:before:text-gray-500 max-[1439px]:before:content-['Waiting'] max-[899px]:col-start-1 max-[899px]:row-auto max-[899px]:text-left ${
                          isOldest(row.needsReconciliationAt) ? "text-gray-900" : "text-gray-600"
                        }`}
                      >
                        {waitingFor(row.needsReconciliationAt)}
                      </td>
                      {/* Rows 1058 and 1059. Three actions used to be drawn
                          identically - same outline, same AlertTriangle - so the one
                          that writes money off to the bank looked exactly like the
                          routine one. The write-off is the only filled, heavy action
                          here; the two that move nothing are quiet outlines.
                          Every explanation used to live in a title attribute, which a
                          touch screen never shows and a keyboard cannot reach, so each
                          action now carries its reason as text under it, and the button
                          names that text with aria-describedby. The sentences are
                          shorter than the titles were so the queue stays scannable; no
                          fact is dropped from them. */}
                      {/* Row 1204: the cell every action on this screen lives in, pinned
                          to the card's right edge so it is on screen at 1024, where the
                          six cells before it are wider than the card. */}
                      <td className="sticky right-0 z-10 min-w-[18rem] max-w-[18rem] border-l border-gray-100 bg-white px-4 py-3 text-left max-[1439px]:static max-[1439px]:col-span-2 max-[1439px]:row-start-4 max-[899px]:col-span-1 max-[899px]:row-auto max-[1439px]:mt-2 max-[1439px]:min-w-0 max-[1439px]:max-w-none max-[1439px]:border-l-0 max-[1439px]:border-t max-[1439px]:border-gray-100 max-[1439px]:bg-transparent max-[1439px]:px-0 max-[1439px]:pb-0 max-[1439px]:pt-3">
                        {/* Rows 482 and 483. The lost-claim sentence is too long for the
                            Order column - but a title attribute puts it out of reach of a
                            touch screen and a keyboard, which is the fault row 1059 named
                            for the actions. So the row says the state in a line and the
                            sentence as visible text under it, the same way each action
                            carries its reason, and on this row it carries the action's
                            reason too rather than repeating it in a second paragraph. The
                            Order column keeps the id and the date, and nothing else. */}
                        {/* Row 1184. The stamped sentence, in the cell where the action is,
                            because it is the reason the action exists: the order did not
                            complete, the money was kept, and a person decides. It is the
                            shared constant rather than a second wording, so the row and the
                            order cannot disagree. The generic note under the button stays on
                            these rows too - that is about what pressing it does - and the
                            button names both blocks. */}
                        {/* Row 1260. The row's own reason, where the action is. It used to sit
                            in the Order column: a 320px block inside a 113px cell, where a cap
                            wider than its cell does nothing and the sentence wrapped one or two
                            words a line - on the row where someone records what the payment did.
                            The families below already say their sentences here, in the one place
                            on the row wide enough to read them, and this is the same treatment
                            for the reasons that are not one of those families. A lost-chargeback
                            row keeps its own note instead, because that note is this reason. */}
                        {ownReason(row) && !offersChargebackClose(row) && (
                          <div
                            data-testid="action-detail"
                            className="mb-1 max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500"
                          >
                            {ownReason(row)}
                          </div>
                        )}
                        {isCompletionRefusedReconciliation(row) && (
                          <div
                            id={`completion-refused-why-${row.id}`}
                            data-testid="action-detail"
                            className="mb-1 max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500"
                          >
                            <span className="block font-medium text-gray-700">
                              The order did not complete
                            </span>
                            {COMPLETION_REFUSED_RECONCILIATION_REASON}
                          </div>
                        )}
                        {isLostClaimReconciliation(row) && (
                          <div
                            id={`lost-claim-why-${row.id}`}
                            data-testid="action-detail"
                            className="mb-1 max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500"
                          >
                            <span className="block font-medium text-gray-700">
                              Completion did not go through
                            </span>
                            {LOST_CLAIM_ROW_SENTENCE}
                          </div>
                        )}
                        {offersChargebackClose(row) ? (
                          <div className="flex flex-col items-end gap-1">
                            <button
                              onClick={() => openChargeback(row)}
                              disabled={clearing === row.id}
                              aria-describedby={`action-why-${row.id}`}
                              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 focus:bg-red-700 disabled:opacity-50"
                            >
                              <AlertTriangle size={14} />
                              {clearing === row.id
                                ? "Recording..."
                                : chargebackCloseLabel(
                                    chargebackCloseAsksProvider(row),
                                    chargebackCloseKeepsRefund(row),
                                  )}
                            </button>
                            <p
                              id={`action-why-${row.id}`}
                              data-testid="action-detail"
                              className="max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500"
                            >
                              {chargebackCloseNote(chargebackCloseAsksProvider(row))}
                            </p>
                          </div>
                        ) : rowMoney(row) === "unknown" ? (
                          <div className="flex flex-col items-start gap-1">
                            <span className="whitespace-nowrap text-xs font-semibold text-gray-900">
                              {UNKNOWN_FIGURES_LABEL}
                            </span>
                            <p
                              data-testid="action-detail"
                              className="max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500"
                            >
                              {UNKNOWN_FIGURES_SENTENCE}
                            </p>
                          </div>
                        ) : totalNotRead(row) ? (
                          <div className="flex flex-col items-start gap-1">
                            <span className="whitespace-nowrap text-xs font-semibold text-gray-900">
                              {TOTAL_NOT_READ_LABEL}
                            </span>
                            <p
                              data-testid="action-detail"
                              className="max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500"
                            >
                              {TOTAL_NOT_READ_SENTENCE}
                            </p>
                          </div>
                        ) : rowMoney(row) === "full" ? (
                          <div className="flex flex-col items-end gap-1">
                            <button
                              onClick={() => void clear(row, "close")}
                              disabled={clearing === row.id}
                              aria-describedby={`action-why-${row.id}`}
                              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:border-gray-900 hover:bg-gray-900 hover:text-white focus:border-gray-900 focus:bg-gray-900 focus:text-white disabled:opacity-50"
                            >
                              {clearing === row.id ? "Closing..." : "Close as refunded"}
                            </button>
                            <p
                              id={`action-why-${row.id}`}
                              data-testid="action-detail"
                              className="max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500"
                            >
                              The money has already gone back in full, so this closes the order as
                              Cancelled. Nothing is completed and no money is moved.
                            </p>
                          </div>
                        ) : rowMoney(row) === "partial" ? (
                          <div className="flex flex-col items-start gap-1">
                            <span className="whitespace-nowrap text-xs font-semibold text-gray-900">Refunded in part</span>
                            <p
                              data-testid="action-detail"
                              className="max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500">
                              The money came back in part, so the order is still open: closing it
                              would say the buyer got all of it back.
                            </p>
                          </div>
                        ) : rowMoney(row) === "committed" ? (
                          <div className="flex flex-col items-start gap-1">
                            <span className="whitespace-nowrap text-xs font-semibold text-gray-900">
                              Refund committed, not paid out
                            </span>
                            <p
                              data-testid="action-detail"
                              className="max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500">
                              {committedRefusal(row)}
                            </p>
                            {/* A dispute-stamped committed row with no case is the one shape here
                                that has an action: the chargeback close refuses it (the order is not
                                Paid) and the clear action takes it, closing the row and recording
                                what the provider shows. Without this the sentence named a path and
                                the row offered nothing to press.

                                Gated on the same condition the sentence's no-case branch uses, and
                                that is the money half of it: a row that has a case reads "The case on
                                the order page is where a refund is decided and recorded", and a
                                clear control beside that sentence would take the row off the queue
                                with no loss recorded and nothing having asked whether the bank took
                                the money. The button belongs to the branch that says there is no
                                case to ask on.

                                And on the status the claim takes, because the rest of that condition
                                is not copy: the clear action completes a stamped order through a
                                claim that matches the writer's statuses and nothing else, and a
                                cancelled order under a dispute is in neither of them, so the route
                                refuses this control instead of closing the row. A control that
                                cannot do what the sentence beside it says is worse than the sentence
                                alone. Where the claim refuses, the sentence says the queue cannot
                                close the row and this renders nothing. */}
                            {isDisputeReconciliation(row) && !row.openCaseId && clearActionCompletes(row) && (
                              <button
                                onClick={() => void clear(row)}
                                disabled={clearing === row.id}
                                aria-describedby={`action-why-${row.id}`}
                                className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:border-gray-900 hover:bg-gray-900 hover:text-white focus:border-gray-900 focus:bg-gray-900 focus:text-white disabled:opacity-50"
                              >
                                {clearing === row.id ? "Clearing..." : "Clear the stamp"}
                              </button>
                            )}
                          </div>
                        ) : rowMoney(row) === "onRecord" ? (
                          <div className="flex flex-col items-start gap-1">
                            <span className="whitespace-nowrap text-xs font-semibold text-gray-900">
                              {onRecordLabel(row)}
                            </span>
                            <p
                              data-testid="action-detail"
                              className="max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500">
                              {row.recordRefusal?.sentence ?? CONSEQUENCE}
                            </p>
                          </div>
                        ) : decisionOwedOnExpiryQueue(row) ? (
                          <div className="flex flex-col items-start gap-1">
                            <span className="whitespace-nowrap text-xs font-semibold text-gray-900">
                              Decision owed
                            </span>
                            <p
                              id={`expiry-decision-owed-${row.id}`}
                              data-testid="action-detail"
                              className="max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500"
                            >
                              {decisionOwedSentence(row)}{" "}
                              {/* The path used to be prose in this note. At 166px wide the path
                                  alone measured 170px, so it always broke mid-word as
                                  "/dashboard/reconciliation-" then "work:" - unreadable,
                                  uncopyable and unclickable. A link is all three. */}
                              <Link
                                href="/dashboard/reconciliation-work"
                                className="font-medium text-gray-900 underline underline-offset-2 hover:text-black focus:text-black"
                              >
                                Open the expiry queue
                              </Link>
                            </p>
                          </div>
                        ) : (
                          <div className="flex flex-col items-end gap-1">
                            <button
                              onClick={() => void clear(row)}
                              disabled={clearing === row.id}
                              // On a lost-claim row the paragraph above already carries what
                              // this button does, so the button names it instead of printing a
                              // second block under itself.
                              aria-describedby={
                                isCompletionRefusedReconciliation(row)
                                  ? `completion-refused-why-${row.id} action-why-${row.id}`
                                  : isLostClaimReconciliation(row)
                                    ? `lost-claim-why-${row.id}`
                                    : `action-why-${row.id}`
                              }
                              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:border-gray-900 hover:bg-gray-900 hover:text-white focus:border-gray-900 focus:bg-gray-900 focus:text-white disabled:opacity-50"
                            >
                              {clearing === row.id ? "Completing..." : "Complete order"}
                            </button>
                            {!isLostClaimReconciliation(row) && (
                              <p
                                id={`action-why-${row.id}`}
                                data-testid="action-detail"
                                className="max-w-[18rem] max-[1439px]:max-w-none text-[11px] leading-snug text-gray-500"
                              >
                                This asks the payment provider first. If the buyer has already been
                                paid back in full, the order is closed as Cancelled, not completed.
                                Otherwise it checks the units again and, if they are back, completes
                                the order and clears the stamp.
                              </p>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>

          {queueFooter}
        </>
      )}

      {/* Row 1077. One confirmation between the decision and the POST, and the only place
          the loss can be sent from. It prints the amount, the order reference and the shop
          the loss is being written against, because the figure comes off the provider's
          screen and the order comes off this one: a person has to be able to see that the
          two belong together before an action nothing can undo. The amount stays editable
          here, so a wrong figure is corrected in front of the person who typed it.
          Cancelling closes the panel and sends nothing. */}
      {chargeback && (
        <div
          className="fixed inset-0 flex items-center justify-center overflow-y-auto bg-gray-900/60 p-4"
          style={{ zIndex: LAYER.modal }}
        >
          {/* Two regions, not one scrolling column. This panel grew past a phone when the sentence
              explaining the order of the two actions was added, and a panel whose actions are below
              the fold reads as broken on the majority device - scrolling to reach them is not
              "reachable" for a money decision where the person has to weigh a refund against a loss.
              So the body scrolls and the actions sit in a footer that does not: they are always at
              the dialog's bottom edge, inside its height cap, at every width. The explanation keeps
              its whole length; the footer is what closes the gap. */}
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="chargeback-confirm-heading"
            className="my-auto flex max-h-[calc(100vh-2rem)] w-full max-w-lg flex-col rounded-xl bg-white shadow-xl"
          >
            <div className="min-h-0 flex-1 overflow-y-auto p-6">
            <h2 id="chargeback-confirm-heading" className="text-lg font-semibold text-gray-900">
              Record a lost chargeback
            </h2>
            <p className="mt-1 text-sm text-gray-600">
              The bank has this money. Nothing here can undo the record once it is written, so
              check the figure against the payment provider before you confirm.
            </p>

            <dl className="mt-4 grid grid-cols-1 gap-3 rounded-lg border border-gray-200 bg-gray-50 p-4 sm:grid-cols-2">
              <div>
                <dt className="text-xs uppercase tracking-wide text-gray-500">Order</dt>
                <dd className="font-mono text-sm font-semibold text-gray-900" title={chargeback.row.id}>
                  {orderReferenceOf(chargeback.row)}
                </dd>
                <dd className="mt-0.5 break-all font-mono text-[11px] leading-snug text-gray-500">
                  {chargeback.row.id}
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wide text-gray-500">Shop</dt>
                <dd className="text-sm font-semibold text-gray-900">
                  {chargeback.row.shop?.name ?? "No shop recorded"}
                </dd>
                {/* Only when there is a figure to name. `money(null)` is the dash, so a row with
                    no total printed "The order charged —." - a sentence about a charge the row does
                    not record (row 1106). A row with no total is refused on submit by the
                    unpriceable-total sentence, which says the total cannot be read. */}
                {chargeback.row.total === null || chargeback.row.total === undefined ? null : (
                  <dd className="mt-0.5 text-[11px] leading-snug text-gray-500">
                    The order charged {money(chargeback.row.total)}.
                  </dd>
                )}
              </div>
            </dl>

            <label htmlFor="chargeback-amount" className="mt-4 block text-sm font-semibold text-gray-800">
              Amount the bank took (EGP)
            </label>
            <input
              id="chargeback-amount"
              value={chargeback.amount}
              onChange={(e) => {
                setChargeback({ ...chargeback, amount: e.target.value });
                // A refusal belongs to the figure that raised it: leaving it above a corrected
                // figure put a red sentence and a valid echo on screen at the same time.
                setChargebackError("");
              }}
              inputMode="decimal"
              autoFocus
              aria-describedby="chargeback-amount-why chargeback-amount-recorded"
              className="mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <p id="chargeback-amount-why" className="mt-1 text-xs text-gray-500">
              Enter what the dispute took, as the payment provider shows it: {CHARGEBACK_AMOUNT_HINT}.
              This is recorded on the order and is what the bank's loss is written at.
            </p>

            {/* What the figure just typed means on this row, before the reason is asked for: the
                reading order is what the bank took, what that means here, why the reason is being
                recorded, then the figure that will be written. It sits here rather than at the end
                of the body because the end of the body is below the fold on a phone - the sentence
                explaining why a refund belongs to a case is the one thing on this screen a person
                cannot act without, and it measured 19px past the bottom of a 390x844 viewport where
                it used to sit. Position, not length: the sentence keeps its whole length. */}
            {armExplainsWhy && (
              <p
                id="chargeback-reduce-why"
                className="mt-4 rounded-lg border border-gray-300 bg-gray-50 p-3 text-xs leading-snug text-gray-700"
              >
                {caseOwnsRefund
                  ? "This refund is held by a case, and its figure is the case's decision rather than this order's. Bringing it down here would not move the money: the case prices the hand refund from its own decision amount, and the close releases what this order owes - so the decision amount would stay recorded as refunded money that never went back. Change it where it was decided: reopen the case and decide the smaller figure, which clears the queued refund and writes the new one. The loss can then be recorded here."
                  : "This refund is not in a state this screen brings down: the reduction moves the queued figure and lets the sweep pay it, which is true of a pending or a manual refund. A disputed refund is the bank's, and an unverified one has to be read at the provider first. The loss can still be recorded here."}
              </p>
            )}

            <label htmlFor="chargeback-reason" className="mt-4 block text-sm font-semibold text-gray-800">
              Why is this order being closed as a lost chargeback?
            </label>
            <textarea
              id="chargeback-reason"
              value={chargeback.reason}
              onChange={(e) => {
                setChargeback({ ...chargeback, reason: e.target.value });
                setChargebackError("");
              }}
              rows={3}
              className="mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <p className="mt-1 text-xs text-gray-500">
              The reason is recorded on the order with the amount. The order keeps its status, its
              stock and its refunded amount.
            </p>

            {chargebackError && (
              <p role="alert" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                {chargebackError}
              </p>
            )}

            {/* The last thing read before confirming is the figure that will be written, in the
                form the record carries it. The slot is always on screen and always has a
                sentence, because it is the amount field's description: an id that appears and
                disappears gives a screen reader silence where a description was promised, and a
                line that vanishes tells the operator nothing about why. Above the order's total
                it states the refusal in the same slot instead of going quiet, so the reason
                arrives before the click rather than after it. */}
            <p id="chargeback-amount-recorded" className="mt-4 text-sm font-medium text-gray-800">
              {amountSentence}
            </p>
            {/* Announced, but only once it settles: this is recomputed on every keystroke, and a
                live region on the visible line read 487.99 as five figures. The visible line
                stays immediate; the announcement follows half a second after the typing stops. */}
            <span aria-live="polite" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" }}>
              {announcedAmount}
            </span>

            {offersReduction && parsedAmount?.ok && (
              <p
                id="chargeback-reduce-why"
                className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs leading-snug text-amber-900"
              >
                This order still has {money(queuedMinor / 100)} queued as a refund, and the bank took{" "}
                {parsedAmount.recorded} EGP. Recording the loss now would cancel that whole refund and
                leave {money((queuedMinor - parsedAmount.minor) / 100)} owed to the buyer with nothing on
                the order saying so, so the loss waits: bring the refund down to the bank's figure first,
                the sweep pays it on its own rules, and you record the loss once it has been paid.
              </p>
            )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-3 rounded-b-xl border-t border-gray-200 bg-white p-4">
              <button
                type="button"
                onClick={cancelChargeback}
                disabled={clearing === chargeback.row.id}
                className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                Cancel, send nothing
              </button>
              {offersReduction && parsedAmount?.ok && (
                <button
                  type="button"
                  onClick={() => void reduceRefundToTheBankFigure()}
                  disabled={clearing === chargeback.row.id}
                  className="rounded-lg border border-amber-500 bg-amber-50 px-4 py-2 text-sm font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                >
                  {clearing === chargeback.row.id
                    ? "Reducing..."
                    : `Bring the refund down to ${parsedAmount.recorded} EGP`}
                </button>
              )}
              {/* `aria-disabled` rather than `disabled`: a disabled button is out of the tab order, so a
                  reader tabbing the panel never lands on it and never hears the sentence that says why
                  the loss is waiting. It stays focusable and it answers when pressed. */}
              <button
                type="button"
                onClick={() => void recordChargebackLoss()}
                aria-disabled={offersReduction}
                aria-describedby={offersReduction || armExplainsWhy ? "chargeback-reduce-why" : undefined}
                disabled={clearing === chargeback.row.id}
                className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50 aria-disabled:opacity-50"
              >
                <AlertTriangle size={14} />
                {clearing === chargeback.row.id ? "Recording..." : "Record the loss"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ReconciliationQueuePage;

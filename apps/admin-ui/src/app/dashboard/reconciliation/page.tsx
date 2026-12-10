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

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { clampPage } from "@packages/utils/list-page";
import { formatEgp } from "@packages/utils/currency";
import { REFUND_DECIDED_STATES } from "@packages/utils/order-status";
import { isCashOnDelivery } from "@packages/utils/payment-method";
import {
  COMPLETION_REFUSED_RECONCILIATION_REASON,
  isCompletionRefusedReconciliation,
  isLostClaimReconciliation,
  isPaymentUnconfirmedAtExpiry,
  isProviderUnreachableAtExpiry,
  isStrandedPaymentReconciliation,
} from "@packages/utils/reconciliation-reason";
import {
  chargebackCloseLabel,
  chargebackCloseNote,
  lostChargebackCloseable,
} from "@packages/utils/reconciliation-chargeback";
import { AlertTriangle, ChevronLeft, ChevronRight, Copy, RefreshCw } from "lucide-react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { useIsNarrowQueue } from "apps/admin-ui/src/hooks/useIsNarrowQueue";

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
  status: string;
  // The route can answer without a total; the cell shows the dash rather than zero.
  total: number | null;
  paymentMethod?: string | null;
  refundStatus?: string | null;
  refundedMinor?: number | null;
  needsReconciliationAt: string;
  reconciliationReason?: string | null;
  // Row 1189. Which of the four facts the stamp is, written with it. Absent on rows stamped
  // before it existed, and the sentence below is then what decides - the predicates take the
  // row so both are read in one place.
  reconciliationKind?: string | null;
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

// What the money was paid with, in words. The column printed the stored value, so
// a row read "card" beside "EGP 487.00" - one of those two is a database value and
// the operator reading the row should not have to know which. "Cash on Delivery"
// is what checkout writes, "cash" is the id the cart panel offers, and a hand edit
// can say COD; all three are the same method.
const methodLabel = (method?: string | null) => {
  if (!method) return "-";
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
const orderTotalMinor = (total?: number | null) => Math.round(Number(total ?? 0) * 100);
const rowMoney = (row: ReconciliationQueueRow): "none" | "full" | "partial" | "onRecord" => {
  const total = orderTotalMinor(row.total);
  const refunded = Number(row.refundedMinor ?? 0);
  const status = String(row.refundStatus ?? "");
  if (refunded > 0) {
    if (total > 0 && refunded < total) return "partial";
    // No total to compare against: the route refuses rather than guess.
    return total > 0 ? "full" : "onRecord";
  }
  if (REFUND_DECIDED_STATES.includes(status)) return "onRecord";
  return "none";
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
const onRecordRefusal = (row: ReconciliationQueueRow) =>
  isDisputed(row)
    ? "The buyer's bank has this payment under a dispute, so a close is refused until the dispute is settled. Recording an amount here would not change that."
    : "A refund is on this order but the amount is not recorded here, so a close is refused until the whole order is back.";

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
  return close.ok || close.needsProviderCheck === true;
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

const ReconciliationQueuePage = () => {
  const [rows, setRows] = useState<ReconciliationQueueRow[]>([]);
  // Below the breakpoint the queue is a stack of blocks, not a table with a pinned column.
  const narrow = useIsNarrowQueue();
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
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
      setTotal(Number(res.data?.total ?? 0));
      const pages = Math.max(1, Number(res.data?.totalPages ?? 1));
      setTotalPages(pages);
      clampPage(wantedPage, pages, setPage);
    } catch (err: any) {
      // A failed read must not read as "nothing needs a decision".
      setRows([]);
      setTotal(0);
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
        ? `Why is order ${row.id.slice(-6)} being closed as refunded?\n\nThe money has already gone back, so this closes the order as Cancelled instead of completing it. The reason is recorded on the order.`
        : `Why is order ${row.id.slice(-6)} being completed?\n\nThis is recorded on the order and shown to whoever reads it next. The units are checked again before anything is completed.`
    );
    if (reason === null) return;
    if (!reason.trim()) {
      setClearError("A reason is required: the route records it against the order.");
      return;
    }
    setClearing(row.id);
    setClearError("");
    setNotice("");
    try {
      const res = await axiosInstance.post(
        `/order/api/admin-clear-reconciliation/${row.id}`,
        { reason: reason.trim() },
        { requestOptions: { quiet: true } }
      );
      setNotice(
        res.data?.message ||
          (kind === "close"
            ? "The order was closed as refunded and the reconciliation stamp cleared."
            : "Order completed and the reconciliation stamp cleared.")
      );
      await load(page);
    } catch (err: any) {
      // The 409s are the useful answers here - units still gone, the order moved
      // on, no buyer recorded, no stamp left - so the route's own words are what
      // the operator sees.
      setClearError(
        err?.response?.data?.message ||
          (kind === "close"
            ? "The order could not be closed. Nothing was changed; reload before trying again."
            : "The order could not be completed. Nothing was changed; reload before trying again.")
      );
    } finally {
      setClearing("");
    }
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

  const recordChargebackLoss = async () => {
    if (!chargeback) return;
    const row = chargeback.row;
    const amount = Number(String(chargeback.amount).replace(/,/g, "").trim());
    if (!chargeback.amount.trim() || !Number.isFinite(amount) || amount <= 0) {
      setChargebackError("The amount the bank took is required, in EGP, as a number above zero.");
      return;
    }
    const amountMinor = Math.round(amount * 100);
    if (amountMinor > orderTotalMinor(row.total)) {
      setChargebackError(
        `That is more than the order charged (${money(row.total)}), so it cannot be this order's loss. Nothing was sent.`
      );
      return;
    }
    if (!chargeback.reason.trim()) {
      setChargebackError("A reason is required: the route records it against the order.");
      return;
    }
    const reason = chargeback.reason.trim();
    setClearing(row.id);
    setChargebackError("");
    setClearError("");
    setNotice("");
    try {
      const res = await axiosInstance.post(
        `/order/api/admin-close-lost-chargeback/${row.id}`,
        { amountMinor, reason },
        { requestOptions: { quiet: true } }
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
      await load(page);
    } catch (err: any) {
      // The panel stays open on a refusal, with the figure still in the field: the
      // message says nothing was written, so the person can correct what the server
      // refused rather than retyping the whole thing.
      setChargebackError(
        err?.response?.data?.message ||
          "The chargeback loss could not be recorded. Nothing was changed; reload before trying again."
      );
    } finally {
      setClearing("");
    }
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

  // The order reference, its date and its own reason sentence. One copy, rendered by the
  // table's first cell and by the narrow block, so the two cannot drift apart.
  const orderRef = (row: ReconciliationQueueRow, stacked = false) => (
    <>
      {/* The order id is the way to see what happened to the money,
          and the 409s name the provider and the amount, so the order
          has to be one click away. The tail is what a person reads;
          the full id is on hover and one click away for pasting. */}
      <div className="flex items-center gap-2">
        <Link
          href={`/order/${row.id}`}
          title={row.id}
          className="font-mono text-xs text-blue-700 hover:underline"
        >
          {row.id.slice(-6)}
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
      {/* A lost-chargeback row says the same thing in the action cell,
          in a column wide enough to read. Printing it here too put a
          13-line sliver beside the sentence that repeats it. */}
      {ownReason(row) && !offersChargebackClose(row) && (
        <div className={stacked ? "mt-2 text-sm text-gray-600" : "mt-1 max-w-xs text-xs text-gray-500"}>
          {ownReason(row)}
        </div>
      )}
    </>
  );

  // The five facts before the decision, one renderer each, the way the decision cell already
  // works: `stacked` picks the narrow anatomy (a labelled pair inside the block) and the default
  // picks the table's cell. One function per fact is what stops the two widths disagreeing about
  // the same number - this cut had the table printing the wait as bare coloured text and the block
  // printing it as a pill, which is two meanings for one figure in the change whose whole point is
  // the narrow width.
  const buyerCell = (row: ReconciliationQueueRow, stacked = false) =>
    stacked ? (
      <div>
        <dt className="text-xs uppercase tracking-wide text-gray-500">Buyer</dt>
        <dd className="text-sm text-gray-900">{row.user?.name ?? "No buyer"}</dd>
      </div>
    ) : (
      <td className="max-w-[8rem] truncate px-4 py-3" title={row.user?.name ?? "No buyer"}>
        {row.user?.name ?? "No buyer"}
      </td>
    );

  const shopCell = (row: ReconciliationQueueRow, stacked = false) =>
    stacked ? (
      <div>
        <dt className="text-xs uppercase tracking-wide text-gray-500">Shop</dt>
        <dd className="text-sm text-gray-900">{row.shop?.name ?? "-"}</dd>
      </div>
    ) : (
      <td className="max-w-[8rem] truncate px-4 py-3" title={row.shop?.name ?? ""}>
        {row.shop?.name ?? "-"}
      </td>
    );

  const totalCell = (row: ReconciliationQueueRow, stacked = false) =>
    stacked ? (
      <div>
        <dt className="text-xs uppercase tracking-wide text-gray-500">Total</dt>
        <dd className="whitespace-nowrap text-base font-semibold tabular-nums text-gray-900">
          {money(row.total)}
        </dd>
      </div>
    ) : (
      <td className="whitespace-nowrap px-4 py-3">{money(row.total)}</td>
    );

  const methodCell = (row: ReconciliationQueueRow, stacked = false) =>
    stacked ? (
      <div>
        <dt className="text-xs uppercase tracking-wide text-gray-500">Method</dt>
        <dd className="text-sm text-gray-900">{methodLabel(row.paymentMethod)}</dd>
      </div>
    ) : (
      <td className="whitespace-nowrap px-4 py-3">{methodLabel(row.paymentMethod)}</td>
    );

  // The wait is the one fact that changes shape rather than only wrapping: a pill needs room
  // beside it, so the block gets the pill and the table keeps the bare figure. The number, the
  // colour rule and the unit are the same call in both.
  const waitingCell = (row: ReconciliationQueueRow, stacked = false) =>
    stacked ? (
      <div>
        <dt className="text-xs uppercase tracking-wide text-gray-500">Waiting</dt>
        <dd className="mt-0.5">
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium tabular-nums ${
              isOldest(row.needsReconciliationAt)
                ? "bg-amber-50 text-amber-800"
                : "bg-gray-100 text-gray-700"
            }`}
          >
            {waitingFor(row.needsReconciliationAt)}
          </span>
        </dd>
      </div>
    ) : (
      <td
        className={`whitespace-nowrap px-4 py-3 font-medium tabular-nums ${
          isOldest(row.needsReconciliationAt) ? "text-gray-900" : "text-gray-600"
        }`}
      >
        {waitingFor(row.needsReconciliationAt)}
      </td>
    );

  // Everything the row's decision cell says, and the control it carries. `stacked` is the
  // narrow anatomy: the sentences run the full width of the block instead of being capped at
  // the column's 18rem, and the control sits at the block's left edge because there is no
  // column edge to line up with any more.
  const rowAction = (row: ReconciliationQueueRow, stacked = false) => {
    const align = stacked ? "items-start" : "items-end";
    const note = stacked ? "max-w-none" : "max-w-[18rem]";
    const noteText = stacked ? "text-xs" : "text-[11px]";
    return (
      <>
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
      {isCompletionRefusedReconciliation(row) && (
        <div
          id={`completion-refused-why-${row.id}`}
          className={`mb-1 ${note} ${noteText} leading-snug text-gray-500`}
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
          className={`mb-1 ${note} ${noteText} leading-snug text-gray-500`}
        >
          <span className="block font-medium text-gray-700">
            Completion did not go through
          </span>
          {LOST_CLAIM_ROW_SENTENCE}
        </div>
      )}
      {offersChargebackClose(row) ? (
        <div className={`flex flex-col ${align} gap-1`}>
          <button
            onClick={() => openChargeback(row)}
            disabled={clearing === row.id}
            aria-describedby={`action-why-${row.id}`}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 focus:bg-red-700 disabled:opacity-50"
          >
            <AlertTriangle size={14} />
            {clearing === row.id
              ? "Recording..."
              : chargebackCloseLabel(chargebackCloseAsksProvider(row))}
          </button>
          <p
            id={`action-why-${row.id}`}
            className={`${note} ${noteText} leading-snug text-gray-500`}
          >
            {chargebackCloseNote(chargebackCloseAsksProvider(row))}
          </p>
        </div>
      ) : rowMoney(row) === "full" ? (
        <div className={`flex flex-col ${align} gap-1`}>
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
            className={`${note} ${noteText} leading-snug text-gray-500`}
          >
            The money has already gone back in full, so this closes the order as
            Cancelled. Nothing is completed and no money is moved.
          </p>
        </div>
      ) : rowMoney(row) === "partial" ? (
        <div className={`flex flex-col ${align} gap-1`}>
          <span className="whitespace-nowrap text-xs font-semibold text-gray-900">Refunded in part</span>
          <p className={`${note} ${noteText} leading-snug text-gray-500`}>
            The money came back in part, so the order is still open: closing it
            would say the buyer got all of it back.
          </p>
        </div>
      ) : rowMoney(row) === "onRecord" ? (
        <div className={`flex flex-col ${align} gap-1`}>
          <span className="whitespace-nowrap text-xs font-semibold text-gray-900">
            {onRecordLabel(row)}
          </span>
          <p className={`${note} ${noteText} leading-snug text-gray-500`}>
            {onRecordRefusal(row)}
          </p>
        </div>
      ) : decisionOwedOnExpiryQueue(row) ? (
        <div className={`flex flex-col ${align} gap-1`}>
          <span className="whitespace-nowrap text-xs font-semibold text-gray-900">
            Decision owed
          </span>
          <p
            id={`expiry-decision-owed-${row.id}`}
            className={`${note} ${noteText} leading-snug text-gray-500`}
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
        <div className={`flex flex-col ${align} gap-1`}>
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
              className={`${note} ${noteText} leading-snug text-gray-500`}
            >
              This asks the payment provider first. If the buyer has already been
              paid back in full, the order is closed as Cancelled, not completed.
              Otherwise it checks the units again and, if they are back, completes
              the order and clears the stamp.
            </p>
          )}
        </div>
      )}
      </>
    );
  };

  return (
    <div className="p-6">
      <div className="flex items-start justify-between gap-4">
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

      {/* An empty queue is a sentence, not a seven-column table with a pager for
          its single empty page. */}
      {!loading && !error && rows.length === 0 ? (
        <div className="mt-6 rounded-xl border border-gray-200 bg-white px-6 py-12 text-center text-sm text-gray-600">
          Nothing is waiting for a decision.
        </div>
      ) : (
        <>
          {/* The narrow anatomy: one block per row, every fact at the card's full width and
              the decision inside the block. The table below is the wide anatomy and is not
              rendered at all here - two copies of these controls in one document would be two
              tab stops and two ids for the same aria-describedby. */}
          {narrow && (
            <div className="mt-6 space-y-3">
              {loading && (
                <div className="rounded-xl border border-gray-200 bg-white px-6 py-8 text-center text-sm text-gray-500">
                  Reading the queue...
                </div>
              )}
              {!loading && error && (
                <div className="rounded-xl border border-gray-200 bg-white px-6 py-8 text-center text-sm text-red-600">
                  {error}
                </div>
              )}
              {!loading &&
                !error &&
                rows.map((row) => (
                  <div
                    key={row.id}
                    data-testid={`reconciliation-block-${row.id}`}
                    className="rounded-xl border border-gray-200 bg-white p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      {/* The label the table gets from its header. It is the one fact on the row
                          a person reads out loud, and the block was the only place it had none. */}
                      <div className="min-w-0">
                        <div className="text-xs uppercase tracking-wide text-gray-500">Order</div>
                        {orderRef(row, true)}
                      </div>
                      <dl className="shrink-0 text-right">{totalCell(row, true)}</dl>
                    </div>
                    <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2">
                      {buyerCell(row, true)}
                      {shopCell(row, true)}
                      {methodCell(row, true)}
                      {waitingCell(row, true)}
                    </dl>
                    <div className="mt-3 border-t border-gray-100 pt-3">{rowAction(row, true)}</div>
                  </div>
                ))}
            </div>
          )}

          {!narrow && (
          <div className="mt-6 overflow-x-auto rounded-xl border border-gray-200 bg-white">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-left text-gray-600">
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
              <tbody className="divide-y divide-gray-100">
                {loading && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-gray-500">
                      Reading the queue...
                    </td>
                  </tr>
                )}
                {!loading && error && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-red-600">
                      {error}
                    </td>
                  </tr>
                )}
                {!loading &&
                  !error &&
                  rows.map((row) => (
                    <tr key={row.id}>
                      <td className="px-4 py-3">
                        {orderRef(row)}
                      </td>
                      {buyerCell(row)}
                      {shopCell(row)}
                      {totalCell(row)}
                      {methodCell(row)}
                      {waitingCell(row)}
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
                      <td className="sticky right-0 z-10 min-w-[18rem] border-l border-gray-100 bg-white px-4 py-3 text-right">
                        {rowAction(row)}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          )}

          <div className="mt-4 flex items-center justify-between text-sm text-gray-600">
            <span>
              {total} order{total === 1 ? "" : "s"} waiting
            </span>
            <div className="flex items-center gap-2">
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
          </div>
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
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/60 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="chargeback-confirm-heading"
            className="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl"
          >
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
                  {chargeback.row.id.slice(-6)}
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
                <dd className="mt-0.5 text-[11px] leading-snug text-gray-500">
                  The order charged {money(chargeback.row.total)}.
                </dd>
              </div>
            </dl>

            <label htmlFor="chargeback-amount" className="mt-4 block text-sm font-semibold text-gray-800">
              Amount the bank took (EGP)
            </label>
            <input
              id="chargeback-amount"
              value={chargeback.amount}
              onChange={(e) => setChargeback({ ...chargeback, amount: e.target.value })}
              inputMode="decimal"
              autoFocus
              aria-describedby="chargeback-amount-why"
              className="mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-red-500"
            />
            <p id="chargeback-amount-why" className="mt-1 text-xs text-gray-500">
              Enter what the dispute took, as the payment provider shows it. This is recorded on
              the order and is what the bank's loss is written at.
            </p>

            <label htmlFor="chargeback-reason" className="mt-4 block text-sm font-semibold text-gray-800">
              Why is this order being closed as a lost chargeback?
            </label>
            <textarea
              id="chargeback-reason"
              value={chargeback.reason}
              onChange={(e) => setChargeback({ ...chargeback, reason: e.target.value })}
              rows={3}
              className="mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-red-500"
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

            <div className="mt-5 flex flex-wrap items-center justify-end gap-3">
              <button
                type="button"
                onClick={cancelChargeback}
                disabled={clearing === chargeback.row.id}
                className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                Cancel, send nothing
              </button>
              <button
                type="button"
                onClick={() => void recordChargebackLoss()}
                disabled={clearing === chargeback.row.id}
                className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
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

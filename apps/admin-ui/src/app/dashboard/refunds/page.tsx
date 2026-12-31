"use client";

// The refunds that need a person.
//
// A refund the payment provider could not settle was visible only as a
// notification that scrolled away: nothing in this dashboard read
// refundStatus, so there was no list, no filter and no queue to work from.
// This is that queue. It is read-only on purpose: the money is moved from the
// order itself, so this screen cannot become a second place that refunds.

import { useCallback, useEffect, useState } from "react";
import { clampPage } from "@packages/utils/list-page";
import { AlertTriangle, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { useAdminStepUp, withStepUp } from "../../../utils/adminStepUp";
import RefundsTable from "./RefundsTable";
import {
  recordOwedNeedsAFigure,
  settleConfirmText,
  settleNoticeText,
  type RefundQueueRow,
} from "../../../utils/refund-queue";
import { refundOwedMinorFromEgp } from "../../../utils/record-owed";

const PAGE_SIZE = 20;

const RefundsNeedingAttentionPage = () => {
  const stepUp = useAdminStepUp();
  const [rows, setRows] = useState<RefundQueueRow[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [settling, setSettling] = useState("");
  const [recordingOwed, setRecordingOwed] = useState("");
  const [recordOwedError, setRecordOwedError] = useState<{ id: string; message: string } | null>(null);
  // A failed settlement is not a failed read: the rows are on screen and still
  // good, so it gets its own line and leaves the footer alone.
  const [settleError, setSettleError] = useState("");
  // The row a person is settling, and the reference they are about to record it
  // with. Row 1442: the route refuses a hand payout that carries no reference, and
  // this screen used to post an empty body, so the queue could not record one at
  // all. The form replaces the confirm dialog rather than sitting beside it: the
  // reference is part of the decision, not a detail after it.
  const [pendingSettle, setPendingSettle] = useState<{
    id: string;
    refundStatus?: string | null;
    settleKind?: RefundQueueRow["settleKind"];
    /**
     * Whether this row still owes money, from the row's own reading (settleNeedsReference). The
     * route refuses a payout with no reference exactly when it has something to pay, so the button
     * asks the same question before the press rather than letting the person type nothing and read
     * a refusal. It is a copy of the route's condition, and the util's comment says so.
     */
    needsReference?: boolean;
    /** Whether the field is required, optional, or priced only when the row is recorded. */
    referenceState?: "required" | "optional" | "unknown";
    /** The row's own `canConfirmProvider`, from the server, for the panel's provider sentence. */
    canConfirmProvider: boolean | null;
    /** The row's own `refundProviderState`, for the hand-payout sentence and no other. */
    refundProviderState?: RefundQueueRow["refundProviderState"];
  } | null>(null);
  const [reference, setReference] = useState("");
  const providerOnly = pendingSettle?.settleKind === "confirm_provider_only";
  // Row 1298: the close arm sends the figure the route will accept and nothing else - no reference,
  // because nothing is paid, and no payout field, because the money is already the buyer's.
  const closesAsChargebackLoss = pendingSettle?.settleKind === "close_chargeback_loss";
  // The row the panel is about, so the figures the person presses on come from the server's own
  // reading of it rather than from anything re-derived here.
  const pendingSettleRow = pendingSettle ? rows.find((row) => row.id === pendingSettle.id) : undefined;

  const load = useCallback(async (wantedPage: number) => {
    setLoading(true);
    setError("");
    try {
      // Quiet: this page draws its own box when the read fails, and the shared
      // toast fired once per retry, stacking five of them beside it.
      const res = await axiosInstance.get(
        `/order/api/admin-refunds-needing-attention?page=${wantedPage}&limit=${PAGE_SIZE}`,
        { requestOptions: { quiet: true } }
      );
      setRows(Array.isArray(res.data?.orders) ? res.data.orders : []);
      setTotal(Number(res.data?.total ?? 0));
      const pages = Math.max(1, Number(res.data?.totalPages ?? 1));
      setTotalPages(pages);
      // Settling the last row on the last page leaves the screen past the end.
      // There is no react-query here, so the clamp runs on the response itself.
      clampPage(wantedPage, pages, setPage);
    } catch (err: any) {
      // A failed read must not read as "nothing needs attention".
      setRows([]);
      setTotal(0);
      setError(
        err?.response?.data?.message ||
          "The refund queue could not be read. Try again before telling anyone it is clear."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(page);
  }, [load, page]);

  // A person paid the buyer. The order leaves the queue because the write that
  // records the settlement flips its status; nothing here moves money.
  //
  // A pending row is a different question from a manual one, so it gets its own
  // words: the provider accepted that refund and may still be sending it, and
  // what this records is a payout the person made by hand. "Have you already sent
  // this refund?" reads on a pending row as "yes, the provider sent it", which is
  // the opposite of what the route writes.
  /**
   * Record what a capless row still owes, on the clear that ends its unattributed mark.
   *
   * One request does both, because the route does both: the figure is written in the update that
   * clears the mark, so a row cannot end up cleared with no amount or priced with the mark still on
   * it. The typed string goes up unparsed - the route refuses "abc", a decimal and a figure above
   * what the order can still owe, and this page would only be a second, weaker parser.
   */
  const recordOwed = async (row: RefundQueueRow, amountText: string) => {
    setRecordOwedError(null);
    setSettleError("");
    setNotice("");
    // A blank box is refused here, before it becomes an absent field: the route reads "no figure"
    // as the plain clear every other caller sends, so a blank would clear the mark and record
    // nothing while the page said it was done.
    const refusal = recordOwedNeedsAFigure(amountText);
    if (refusal) {
      setRecordOwedError({ id: row.id, message: refusal });
      return;
    }
    // EGP in, piastres on the wire: the row, the total and the route's refusal all speak EGP, so
    // the field does too and this is the one place the units change.
    const owedMinor = refundOwedMinorFromEgp(amountText);
    if (owedMinor === null || owedMinor <= 0) {
      setRecordOwedError({
        id: row.id,
        message: "Type the amount in EGP, like 250 or 250.50. Nothing was cleared.",
      });
      return;
    }
    setRecordingOwed(row.id);
    try {
      await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(
          `/order/api/cases/${row.openCaseId}/clear-unattributed`,
          { amountMinor: 0, refundOwedMinor: owedMinor },
          { requestOptions: { quiet: true } },
        )
      );
      await load(page);
      setNotice("The amount this order still owes is recorded, and the unattributed mark is cleared.");
    } catch (err: any) {
      // Beside the row that failed, not in the page's single error line: with several capless rows
      // on screen a person cannot tell which one a shared sentence belongs to.
      setRecordOwedError({
        id: row.id,
        message:
          err?.response?.data?.message ||
          "The amount was not recorded. Nothing was cleared; reload and try again.",
      });
    } finally {
      setRecordingOwed("");
    }
  };

  const settle = async (id: string, referenceText?: string, providerOnly = false) => {
    setSettling(id);
    setSettleError("");
    setNotice("");
    try {
      // Recording a hand payout needs a code entered in the last fifteen minutes, so a
      // refusal is answered with the prompt and the same request once more.
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(
        `/order/api/admin-settle-refund/${id}`,
        providerOnly
          ? { providerOnly: true }
          : closesAsChargebackLoss
          ? {
              // The figure the row carried, sent back as the confirmation the route requires. The
              // person read it in the dialog; the route compares it with the order's own loss.
              chargebackLossMinor: Number(
                rows.find((row) => row.id === id)?.chargebackLossMinor ?? 0
              ),
              // Row 1298's unverified shape: the route refuses an unverified row without the
              // acknowledgement ("Use 'Check provider refund'"), and this screen offers no such
              // control on a close row - so without this the row was listed with a control whose
              // only answer was that refusal. The dialog says the provider is checked when the loss
              // is recorded, and this is that sentence in the request; the acknowledgement is the
              // person's own act, sent on the row's own status rather than from a second gate.
              ...(rows.find((row) => row.id === id)?.refundStatus === "unverified"
                ? { acknowledgeUnverified: true }
                : {}),
            }
          : {
              reference: String(referenceText ?? "").trim(),
              // The acknowledgement the route requires on an unverified row: the person has been
              // told to read the provider, and the route reads it again before any payout. Sending
              // it on the row's own status rather than on a separate tick keeps the screen from
              // becoming a second gate that can disagree with the route about which rows need it.
              ...(pendingSettle?.refundStatus === "unverified" ? { acknowledgeUnverified: true } : {}),
            },
        { requestOptions: { quiet: true } }
        ),
      );
      setPendingSettle(null);
      setReference("");
      await load(page);
      // The route asks the provider first on a pending row, so it can answer that
      // the refund was already sent and only the status write was missing. It also
      // answers with the figure it recorded, and that figure is the only evidence on
      // this screen of whether money moved: a row with nothing left to send answers
      // zero, and this notice used to read the same as one after a real payout (row
      // 1274). The words live beside the confirm sentence so they can be tested.
      setNotice(settleNoticeText(res?.data));
    } catch (err: any) {
      setSettleError(
        err?.response?.data?.message ||
          "The settlement was not recorded. Nothing was written; reload and try again."
      );
    } finally {
      setSettling("");
    }
  };

  return (
    <div className="w-full p-6">
      {/* Stacked below md. Side by side, the button took its width out of the paragraph: at
          390 the heading and intro were squeezed to about 180px and a four-line description
          rendered as ten short lines. Below md the paragraph gets the row, and from md up
          this is the header it was. */}
      <div className="flex flex-col items-start gap-4 mb-6 md:flex-row md:items-start md:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Refunds to settle</h1>
          <p className="text-sm text-gray-600 mt-1">
            Refunds that need a person to finish them, oldest first.
          </p>
        </div>
        <button
          onClick={() => void load(page)}
          className="inline-flex items-center gap-2 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
        >
          <RefreshCw size={16} />
          Refresh
        </button>
      </div>

      {error && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          <AlertTriangle size={18} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {settleError && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          <AlertTriangle size={18} className="mt-0.5 shrink-0" />
          <span>{settleError}</span>
        </div>
      )}

      {notice && (
        <div
          role="status"
          data-testid="refund-settle-notice"
          className="mb-4 rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-800"
        >
          {notice}
        </div>
      )}

      {pendingSettle && (
        <div data-testid="refund-settle-panel" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="mb-3">
            {providerOnly
              ? "Check whether the payment provider already sent this refund and record it if confirmed. No payout will be sent."
              : settleConfirmText(pendingSettle.refundStatus, pendingSettle.settleKind, pendingSettle.canConfirmProvider, pendingSettle.refundProviderState)}
          </p>
          {closesAsChargebackLoss && pendingSettle.refundStatus === "unverified" && (
            // What the acknowledgement means, said where the person presses it: this row's refund
            // was never confirmed, so recording the loss asks the provider once and closes the row
            // on that answer. A control that sent the acknowledgement silently would be the same
            // defect one layer in - the operator would have asserted a check nobody told them about.
            <p className="mb-3">
              This row's refund was never confirmed, so recording the loss asks the payment provider
              once and closes the row on what it answers.
            </p>
          )}
          {!providerOnly && pendingSettleRow?.chargebackPayoutNote && (
            // The three figures, on screen at the moment of the press: what the row promised, what
            // the bank returned directly, and what is left for us to send. A part-covered lost
            // chargeback is the one row where the obvious answer to "how much?" is wrong, and the
            // person is about to send money on it.
            <p className="mb-3 font-medium" data-testid="refund-settle-chargeback-figures">
              {pendingSettleRow.chargebackPayoutNote}
            </p>
          )}
          {!providerOnly && !closesAsChargebackLoss && (<>
          <label htmlFor="settle-reference" className="block font-medium mb-1">
            Transfer or receipt reference
            {/* Row 1519: the same predicate the button below is disabled by, not the row's kind.
                A confirm-first row that still owes a figure needs the reference in fact - the
                button refuses to press without one - and the label used to key on the kind, so
                the field was required and unmarked. One condition, asked once. */}
            {pendingSettle.referenceState === "required" || (pendingSettle.referenceState === undefined && pendingSettle.needsReference)
              ? " (required)"
              : ""}
          </label>
          <input
            id="settle-reference"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            // The same field as the case panel's, with the same 358px of usable width, at 14px
            // rather than 16px (read from the computed style). The old string measured 351px here
            // and did not clip, so this one is changed for consistency rather than to fix a
            // defect: one field, one prompt. The replacement measures 251.7px.
            placeholder="Bank, wallet or receipt it came from"
            className="block w-full sm:w-96 rounded-lg border border-amber-300 bg-white px-3 py-2 text-amber-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
          />
          <p className="mt-1 mb-3 text-xs">
            {/* Row 1442. Said before the click, because the route refuses a hand payout
                with no reference and the person reading this has usually already sent
                the money: the sentence has to send them to the transfer they made, not
                back to the buyer. */}
            {pendingSettle.referenceState === "required" || (pendingSettle.referenceState === undefined && pendingSettle.needsReference)
              ? // Said before the click, and only where it is true: this row cannot be recorded
                // without it. The sentence used to be unconditional, so a row that owed nothing
                // still told the person the route would refuse.
                "The reference the transfer carries. This row is recorded with it, and it cannot be recorded without one. If you have already sent the money, use that transfer's reference rather than sending it again."
              : pendingSettle.referenceState === "unknown"
                ? // The third state: a queued row this screen cannot price. The route prices it when
                  // it records, and asks for a reference if it finds money still owed - so the copy
                  // says that rather than claiming nothing is owed, which is what it used to say.
                  "The reference the transfer carries, if you have one. This screen cannot price this row: the figure is worked out when it is recorded, and if the order still owes money the route will ask for a reference before it writes."
                : "The reference the transfer carries, if you have one. Nothing is owed on this row, so it can be recorded without it."}
          </p>
          </>)}
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => void settle(pendingSettle.id, reference, providerOnly)}
              disabled={
                settling === pendingSettle.id ||
                // The reference is required where the route requires it: whenever this row still
                // owes money, not only on the hand-payout kind. A confirm-first row that owes a
                // figure was pressable with an empty field and the route was what refused it.
                (pendingSettle.needsReference && reference.trim().length === 0)
              }
              className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-4 py-2 font-semibold text-white hover:bg-amber-500 disabled:opacity-60"
            >
              {providerOnly ? "Check provider" : closesAsChargebackLoss ? "Record the loss" : "Record it"}
            </button>
            <button
              type="button"
              onClick={() => setPendingSettle(null)}
              disabled={settling === pendingSettle.id}
              className="inline-flex items-center rounded-lg border border-amber-400 px-4 py-2 text-amber-900 hover:bg-amber-100 disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="rounded-lg border border-gray-200 bg-white shadow-sm overflow-x-auto">
        <RefundsTable
          rows={rows}
          loading={loading}
          error={error}
          onSettle={(id, status, kind, needsReference, referenceState, canConfirmProvider, refundProviderState) => {
            setSettleError("");
            setNotice("");
            setReference("");
            setPendingSettle({ id, refundStatus: status, settleKind: kind, needsReference, referenceState, canConfirmProvider: canConfirmProvider ?? null, refundProviderState: refundProviderState ?? null });
          }}
          settling={settling}
          onRecordOwed={(row, amountText) => void recordOwed(row, amountText)}
          recordingOwed={recordingOwed}
          recordOwedError={recordOwedError}
        />
      </div>

      {/* One row from sm, two from the smallest width. At 390 the count and the pager shared a
          flex row with no room, so "2 refunds need a person" wrapped to four lines in a column
          beside "Page 1 of 1" and the two buttons. Below sm the count takes the full width on
          its own line and the controls sit under it, which is what a narrow screen has room for;
          from sm the row is unchanged. */}
      <div className="mt-4 flex flex-col gap-2 text-sm text-gray-600 sm:flex-row sm:items-center sm:justify-between">
        <span>
          {/* An unread queue is not an empty one: the count is unknown, and
              saying "0 refunds need a person" would clear it falsely. */}
          {error
            ? "The queue could not be read, so how many refunds need a person is not known."
            : (() => {
                // Two different counts, never one clause doing both jobs. A row a
                // chargeback took back is not work for a person on this screen, so
                // it is not added to "needs a person" and then qualified in the same
                // breath - that read as two rows where there was one, and the first
                // half still invited the action the guard refuses.
                const blockedOnPage = rows.filter((row) => row.handPayoutBlocked).length;
                const actionableOnPage = rows.length - blockedOnPage;
                if (!loading && blockedOnPage > 0 && actionableOnPage === 0) {
                  return blockedOnPage === 1
                    ? "No refund on this page can be settled by hand. The one row here is blocked by a chargeback, and it says why."
                    : `No refund on this page can be settled by hand. All ${blockedOnPage} rows here are blocked, and each says why.`;
                }
                if (blockedOnPage > 0) {
                  // The server's total counts the blocked rows too, so pairing it
                  // with the blocked count said a blocked row needed a person in
                  // the same breath as saying it could not be settled. Two numbers,
                  // two disjoint sets: what a person can act on here, and what they
                  // cannot.
                  return (
                    `${actionableOnPage} on this page ${actionableOnPage === 1 ? "needs" : "need"} a person, ` +
                    `and ${blockedOnPage} here ${blockedOnPage === 1 ? "cannot" : "cannot"} be settled by hand`
                  );
                }
                return `${total} ${total === 1 ? "refund needs" : "refunds need"} a person`;
              })()}
        </span>
        {/* gap-1 below sm: at 390 the three controls measure 105 + 79 + 79 plus two gaps and
            overflow a 278px row by a pixel at gap-2, which dropped "Next" onto a line of its
            own. From sm the original gap returns. */}
        <div className="flex flex-wrap items-center gap-1 sm:gap-2">
          <button
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page <= 1 || loading}
            className="inline-flex items-center gap-1 rounded-lg border border-gray-300 px-3 py-1.5 disabled:opacity-50"
          >
            <ChevronLeft size={16} /> Previous
          </button>
          <span>
            Page {page} of {totalPages}
          </span>
          <button
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            disabled={page >= totalPages || loading}
            className="inline-flex items-center gap-1 rounded-lg border border-gray-300 px-3 py-1.5 disabled:opacity-50"
          >
            Next <ChevronRight size={16} />
          </button>
        </div>
      </div>
    </div>
  );
};

export default RefundsNeedingAttentionPage;

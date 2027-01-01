// The queue's table, as a plain component so it can be rendered and read
// without a browser: the page fetches, this draws.

import Link from "next/link";
import { orderReferenceOf } from "@packages/utils/order-number";
import { formatEgp } from "../../../utils/format-currency";
import {
  chargebackLossOf,
  recordOwedWouldBeRead,
  refundCapOf,
  refundOutstanding,
  refundRecordAboveTotal,
  settleNeedsReference,
  settleReferenceState,
  providerSent,
  reasonStatesTheHandNote,
  reasonStatesTheProviderNote,
  refundReason,
  settleActionLabel,
  lastAttemptLine,
  type RefundQueueRow,
} from "../../../utils/refund-queue";

// An address is one long word, so a narrow block has to break it somewhere.
// Break at the @ (and keep the domain whole) instead of mid-word, and only
// fall back to a hard break when a single part is wider than the block.
const wrappableEmail = (email: string) => {
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return email;
  return (
    <>
      {email.slice(0, at)}
      <wbr />@{email.slice(at + 1)}
    </>
  );
};

const RefundsTable = ({
  rows,
  loading,
  error,
  onSettle,
  settling,
  onRecordOwed,
  recordingOwed,
  recordOwedError,
}: {
  rows: RefundQueueRow[];
  loading?: boolean;
  error?: string;
  onSettle?: (
    id: string,
    refundStatus?: string | null,
    settleKind?: RefundQueueRow["settleKind"],
    needsReference?: boolean,
    referenceState?: "required" | "optional" | "unknown",
    /**
     * The server's own answer to "does this row have a provider to ask", handed to the panel that
     * asks the question. The row's sentence already follows it; without it here the panel would
     * promise a provider check on a row whose route never performs one.
     */
    canConfirmProvider?: boolean | null,
    /**
     * The provider's last reading for this row. The panel's hand-payout sentence is chosen from it,
     * because an order with no live refund and a provider that was asked and could not be read are
     * different instructions for the person deciding whether to send the money themselves. A null
     * reading is neither: nobody asked, and the panel keeps the plain question.
     */
    refundProviderState?: RefundQueueRow["refundProviderState"],
  ) => void;
  settling?: string;
  /**
   * Record what the order still owes, on the row that says none is recorded.
   *
   * The route this posts to is the clear that already ends an unattributed refund, so the figure and
   * the clear are one operation rather than a new route that writes the same column beside it. The
   * box starts blank rather than at 0: a typed 0 is a recorded zero and a blank is "not recorded",
   * and a blank is refused here rather than sent, because the route reads an absent figure as "just
   * clear the mark" - which is what a typo used to look like.
   */
  onRecordOwed?: (row: RefundQueueRow, amountText: string) => void;
  recordingOwed?: string;
  /** The refusal that belongs to one row, shown under that row's control rather than the page's. */
  recordOwedError?: { id: string; message: string } | null;
}) => (
  // Two columns only when there is room for two. The right block is auto-sized, so
  // it takes its max-content width and never gives way: inside a 366px row it left
  // the text side 28px wide, one word per line, and the order link overflowed onto
  // the figure.
  //
  // `lg`, not a measured pixel threshold. From 768 up the dashboard aside is 280px and
  // in the flow, so the row's width is the viewport minus a constant and a viewport
  // breakpoint behaves like a container query on this list. Below 768 the aside is a
  // drawer and the row has the whole viewport, where the two-column layout is wrong
  // anyway - the right block is auto-sized and took 28px off the text side at 366.
  // Either way the rule holds while the aside keeps one width above the breakpoint,
  // which is the one fact that would have to change for this to be wrong. A hard-coded
  // threshold copied from the aside's width would silently go stale if the aside or the
  // content padding moved; the token degrades instead. The price is a narrow band just
  // below `lg`, where a row stacks although two columns would just have fitted. Named as
  // the rule rather than as pixels, so it cannot go stale when the threshold moves.
  <ul className="divide-y divide-gray-100">
    {loading ? (
      <li className="px-4 py-8 text-center text-gray-500">Reading the queue...</li>
    ) : rows.length === 0 ? (
      <li className="px-4 py-8 text-center text-gray-500">
        {error
          ? "Nothing is shown because the queue could not be read."
          : "No refund needs a person right now."}
      </li>
    ) : (
      rows.map((row) => {
        const owed = refundOutstanding(row);
        // The cap this row's money is measured against: the figure it recorded when the queue
        // parked it, or the order's total when it recorded none. `?? 0` on the total treated a
        // missing one as "no cap", which hid a recorded cap and read as permissive.
        const cap = refundCapOf(row);
        // The record's own claim, when it is larger than the order. The owed figure above clamps at
        // zero, so without this the row reads as fully refunded and the excess is silent - which is
        // the one state the drift instrument can only report, shown to the person who could price it.
        const aboveTotal = refundRecordAboveTotal(row);
        // The loss the bank took, on the row listed only so it can be seen (row 4328). Zero on every
        // row that recorded none, which is every row that is not a lost chargeback.
        const loss = chargebackLossOf(row);
        // The arms below, read once. `handPayoutArm` is the reach of the last of them: not the
        // chargeback loss button, which records a loss and takes no reference; not a blocked row,
        // which has no control at all; not a row that settles through its case, which is a link.
        // The control arm is written against it so the two cannot disagree about which rows get
        // here, and the marker below asks the same question about the one control it names.
        const handPayoutArm =
          !(row.settleKind === "close_chargeback_loss" && onSettle) &&
          !row.handPayoutBlocked &&
          !row.settleThroughCase;
        // The payout button itself, which the last arm draws only where the row can be settled and
        // the panel handed a handler - and which is the only control on this screen that asks for a
        // reference (`settleNeedsReference`, passed to it below).
        const handPayoutControl = handPayoutArm && Boolean(row.canSettle) && Boolean(onSettle);
        return (
          <li
            key={row.id}
            data-refund
            className="grid grid-cols-1 items-start gap-y-2 px-4 py-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-x-6"
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <Link
                  href={`/order/${row.id}`}
                  className="font-medium text-blue-600 underline hover:text-blue-700"
                >
                  {orderReferenceOf(row)}
                </Link>
                <span className="text-xs text-gray-500">{row.status ?? ""}</span>
                <span className="text-gray-900">{row.user?.name || "Buyer"}</span>
                <span className="text-xs text-gray-500 break-words">{wrappableEmail(row.user?.email || "")}</span>
                {row.shop?.name ? (
                  <span className="text-xs text-gray-500">&middot; {row.shop.name}</span>
                ) : null}
              </div>
              <p className="mt-1.5 text-gray-900">{refundReason(row)}</p>
              {/* Not on a blocked row: the note is the order's own "it has to be sent
                  by hand", and a sentence inviting the transfer under the reason it
                  cannot happen is the same defect one line down. */}
              {row.refundNote && !row.handPayoutBlocked && !reasonStatesTheHandNote(row) && !reasonStatesTheProviderNote(row) && (
                <p className="mt-1 text-xs text-gray-500 break-words">{row.refundNote}</p>
              )}
              {/* Row 4311: a row whose loss is recorded and which has no refund to send. It carries no
                  control at all, so the sentence is the row: it says the loss is on the order, that
                  nothing is left to do here, and that the row is listed so the loss can be seen rather
                  than because it is waiting on a person. */}
              {row.noActionReason && (
                <p data-no-action-reason className="mt-1 text-xs text-gray-500 break-words">
                  {row.noActionReason}
                </p>
              )}
            </div>
            {/* One column below `lg`, and this block is the right-hand column only where
                there are two: in one column it is the full width of the card, so
                right-aligned nowrap lines overflow to the left and the card clips their
                beginnings - "ast attempt not attempted yet", and a money line missing its
                start on the figure this queue exists to show. Below `lg` it reads as a
                left-aligned paragraph that wraps; from `lg` up it is the column it was. */}
            <div className="flex shrink-0 flex-col items-start gap-1 text-left lg:items-end lg:text-right">
              {/* The row's history, in the block the person acts from rather than in a footnote: a
                  warning someone can act without reading is not a warning, and this queue is worked
                  fast. Two sentences, because there are two facts and they are different - the order
                  has nothing on record, or the read that would have told us did not answer.

                  It states the log and stops there. `historyMissing` is the server's
                  `!ordersWithHistory.has(String(order.id))` (apps/order-service
                  src/controllers/order/orders.ts), the absence of a row in order_events - so what
                  the marker knows is that the order's event log is empty, and what follows is that
                  there is no record of the steps that led here. That is a fact about the LOG, and
                  only about the log: the row's own sentence beside it often gives the reason
                  (a payment taken back through a chargeback, a case decided with its payout not
                  fully recorded), and "Nothing here says why" printed in the same card contradicted
                  it - row todo-01MAAERF14FV07M9T8FX25W69M, ORD-1160 and ORD-1123. A seed, a hand
                  insert and a lost history still look identical from here, so nothing here names
                  one.

                  The advice names the reference field and prints only where that field's control
                  renders. A blocked row has no control at all ("Not payable by hand"), a row
                  settling through its case has a link, and the chargeback loss button takes no
                  reference - so a sentence telling the person to record one on those rows describes
                  an action the row does not offer, which is the second half of the same row.
                  `handPayoutControl` above is that control's own condition, so the sentence cannot
                  drift away from the thing it names. Nothing is disabled, nothing asks for an extra
                  click. */}
              {row.historyMissing === true ? (
                <div
                  data-history-missing
                  className="max-w-[42ch] text-xs text-amber-700 whitespace-normal"
                >
                  This order has no history on record: its event log is empty, so there is no
                  record of the steps that led here.
                  {handPayoutControl ? " Record the reference when you move money on it." : null}
                </div>
              ) : row.historyMissing === null ? (
                <div
                  data-history-missing="unknown"
                  className="max-w-[42ch] text-xs text-amber-700 whitespace-normal"
                >
                  This order's history could not be read just now, so nothing here says whether it
                  has one.
                  {handPayoutControl ? " Record the reference when you move money on it." : null}
                </div>
              ) : null}
              {row.handPayoutBlocked ? (
                // The figure is the invitation. On a row the bank has already
                // refunded there is nothing to send, so the cell says what happened
                // instead of naming an amount to pay.
                row.noActionReason ? (
                  // Row 4328: this row is listed so a loss can be seen, and it printed the phrase
                  // where every row beside it prints a figure - so the one fact it exists to show
                  // needed the order page opened to learn, which is the work this queue saves.
                  //
                  // No colour on this box, so the figure inherits the row's own: the sibling
                  // "still owed" figure sits in a box with no colour class either, and a lighter
                  // number in the same column reads as a lesser fact rather than the same one.
                  //
                  // "loss" and not "the bank took": the row's own sentence already opens with that
                  // actor one line above, and the useful thing to scan for is the class of money -
                  // parallel to "still owed" below. Nothing here needs to say the row cannot be
                  // pressed; "Not payable by hand" says it.
                  //
                  // One class for the sentence in both arms: the amount column's explanation lines
                  // are all `text-xs text-gray-500` ("of <figure>", "last attempt...", "Not payable
                  // by hand"), and the sentence printed at 16px on the row without a figure and at
                  // 12px under the figure made one fact read as two.
                  <div className="whitespace-normal lg:whitespace-nowrap">
                    {loss > 0 ? (
                      <>
                        <span className="mr-1 text-xs text-gray-500">loss</span>
                        <span className="font-semibold">{formatEgp(loss)}</span>
                        <span className="block text-xs text-gray-500">Loss recorded, nothing to refund</span>
                      </>
                    ) : (
                      <span className="text-xs text-gray-500">Loss recorded, nothing to refund</span>
                    )}
                  </div>
                ) : (
                  <div className="text-gray-600 whitespace-normal lg:whitespace-nowrap">
                    {row.handPayoutBlockedLost ? "Taken back by the bank" : "In a chargeback dispute"}
                  </div>
                )
              ) : row.settleThroughCase && providerSent(row) ? (
                // "Paid by the provider" says money left, so the gate is the money that moved and
                // not a figure on the record: the refund route writes a cap when an attempt leaves
                // the buyer owed money, and on a failed or parked attempt nothing settled while the
                // cap is there. A row with a cap, a case, and nothing sent printed this claim too
                // (rows 2786 and 2790). When the money did not move the row falls through to the
                // arms below - the unknown-amount one when no figure was recorded, the still-owed
                // one when one was - and keeps its case link.
                <div className="text-gray-600 whitespace-normal lg:whitespace-nowrap">Paid by the provider</div>
              ) : owed === null ? (
                <div className="text-gray-600 whitespace-normal lg:whitespace-nowrap">
                  No amount recorded
                  {/* Only where the figure would be read. A row whose status makes the cap inert -
                      refunded or disputed, where refundStillOwedMinor answers zero by policy
                      (packages/utils/order-status.ts:504) - gets no control, because the only
                      durable effect there would be that the mark disappears, and the mark is the
                      record saying the provider and the order disagree. It has no row to show on
                      today: refundOutstanding returns null only for the three queued statuses
                      (utils/refund-queue.ts:273-292), so the branch above never reaches a refunded
                      row. The guard stays because that is a property of a helper, not of this cell. */}
                  {onRecordOwed && row.openCaseId && row.refundUnattributedAt && recordOwedWouldBeRead(row) ? (
                    // One line from xl up, stacked below it. A column of controls at every width
                    // made this the one row that stopped reading as a queue row (170px against 90px
                    // for the row beneath it). The one-line row then landed at lg, which is 1024 -
                    // exactly the width where the controls take 399px and crush the sentence into
                    // five short lines, making the row taller than the layout it replaced. So the
                    // direction change waits for xl; below it the controls stack and hug the right
                    // edge from lg, which is the shape that measured well at 1024.
                    <div
                      data-record-owed
                      className="mt-1 flex flex-col items-stretch gap-2 lg:items-end xl:flex-row xl:items-end xl:justify-end"
                    >
                      {row.openCaseOrderNumber ? (
                        // Named on the row rather than left to the case id: the route prices this
                        // figure against that order's total, so a figure refused as too large is
                        // refused against an order the person can see. Without it the same refusal
                        // reads as the row arguing with itself.
                        <span
                          data-record-owed-order
                          className="text-[11px] font-normal text-gray-600 lg:text-right"
                        >
                          Record what belongs to {row.openCaseOrderNumber}
                        </span>
                      ) : null}
                      <label className="flex flex-col gap-0.5 text-[11px] font-normal text-gray-600">
                        Amount owed (EGP)
                        <input
                          aria-label="Amount owed, in EGP"
                          data-record-owed-amount
                          inputMode="decimal"
                          placeholder="e.g. 250.00"
                          // A darker border than the row's own: at gray-300 with a grey placeholder
                          // these read as the quiet non-interactive part of the row, and the only
                          // thing that looked clickable was the button that is not a field.
                          className="w-36 rounded border border-gray-500 bg-white px-2 py-1 text-xs text-gray-900 placeholder:text-gray-500"
                        />
                      </label>
                      <button
                        data-record-owed-submit
                        disabled={recordingOwed === row.id}
                        onClick={(event) => {
                          // The control's own container, found by its marker rather than as the
                          // button's parent: a layout change that wrapped the button on its own
                          // would have made this read an empty string, and an empty amount used to
                          // be a clear. The value goes up unparsed; the route is what judges it.
                          const control = (event.currentTarget as HTMLElement).closest("[data-record-owed]");
                          const amount =
                            (control?.querySelector("[data-record-owed-amount]") as HTMLInputElement | null)?.value ?? "";
                          onRecordOwed(row, amount);
                        }}
                        className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                      >
                        {recordingOwed === row.id ? "Recording..." : "Record it"}
                      </button>
                      {recordOwedError?.id === row.id ? (
                        <p data-record-owed-error className="max-w-56 text-xs text-red-700 lg:max-w-64">
                          {recordOwedError.message}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : owed > 0 ? (
                <div className="whitespace-normal lg:whitespace-nowrap">
                  <span className="mr-1 text-xs text-gray-500">still owed</span>
                  <span className="font-semibold">{formatEgp(owed)}</span>
                  {/* The cap it is out of starts its own line below lg rather than
                      wrapping mid-figure ("of 251.00" / "EGP"): the two numbers read as two
                      numbers, and from lg up the line is one line again. */}
                  {/* The cap is only a cap when it is above what is still owed. On a row where
                      nothing has gone back the two figures are the same number, and "still owed
                      500.00 EGP of 500.00 EGP" reads as a puzzle: the second one adds nothing a
                      person can act on. It stays when a part was refunded, which is the row where
                      the distance between the two is the fact. */}
                  {cap !== null && cap > owed ? (
                    <span className="block text-xs text-gray-500 lg:ml-1 lg:inline">
                      of {formatEgp(cap)}
                    </span>
                  ) : null}
                </div>
              ) : (
                <div className="text-gray-600 whitespace-normal lg:whitespace-nowrap">Nothing left to refund</div>
              )}
              {aboveTotal > 0 ? (
                <div data-record-above-total className="text-xs text-amber-700 whitespace-normal">
                  The record says {formatEgp(aboveTotal)} more went back than this order was worth
                </div>
              ) : null}
              <div className="text-xs text-gray-500 whitespace-normal lg:whitespace-nowrap">
                {/* The whole line, from one reader: the stamp's distance and the count beside it are
                    two facts about the same thing, and the row printed them apart - "not attempted
                    yet" next to "4 attempts", under a sentence saying the retries stopped after
                    four. `lastAttemptLine` reads both (row 957). The order's own creation is still
                    the floor inside `waitedFor`: an attempt dated before the order is a default, not
                    an attempt. */}
                {lastAttemptLine(row)}
              </div>
              {row.settleKind === "close_chargeback_loss" && onSettle ? (
                // Row 1298. This row is not payable by hand and never will be - the bank returned
                // the money - but it used to have no action at all, which is what left it in the
                // queue for good. The one job left is recording the loss, and the dialog behind this
                // button names the figure the route will accept.
                <button
                  onClick={() => onSettle(row.id, row.refundStatus, row.settleKind, false, undefined, row.canConfirmProvider, row.refundProviderState)}
                  disabled={settling === row.id}
                  className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                >
                  {settling === row.id ? "Recording..." : settleActionLabel(row.settleKind)}
                </button>
              ) : row.handPayoutBlocked ? (
                // No action at all: the reason above is the answer, and a button
                // here would invite a payout the route refuses.
                <span className="text-xs text-gray-500">Not payable by hand</span>
              ) : row.settleThroughCase ? (
                <Link
                  href={`/order/${row.id}`}
                  className="inline-flex items-center rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                >
                  Open the case
                </Link>
              ) : handPayoutArm && (row.canSettle || row.canConfirmProvider) ? (
                <>
                  {row.canSettle && onSettle && (
                    <button
                      onClick={() => onSettle(row.id, row.refundStatus, row.settleKind, settleNeedsReference(row), settleReferenceState(row), row.canConfirmProvider, row.refundProviderState)}
                      disabled={settling === row.id}
                      className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    >
                      {settling === row.id ? "Recording..." : settleActionLabel(row.settleKind)}
                    </button>
                  )}
                  {row.canConfirmProvider && onSettle && (
                    <button
                      type="button"
                      // No reference requirement on this arm: the route answers a provider-only
                      // request before it reads a reference, and this dialog renders no field to
                      // type one in, so a gate here would disable the control permanently.
                      onClick={() => onSettle(row.id, row.refundStatus, "confirm_provider_only", false)}
                      disabled={settling === row.id}
                      className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    >
                      {settling === row.id ? "Checking..." : "Check provider refund"}
                    </button>
                  )}
                </>
              ) : row.refundStatus === "manual_pending" ? (
                // Nothing can settle this row from here: the queue's route refuses a
                // case's manual_pending row, and `settleThroughCase` is false because no
                // case is still at manual_pending + decided, so there is no case to open.
                //
                // This branch used to print "Settled through the case", which asserts a
                // settlement that never happened. A row reaches it with the order still
                // saying a hand refund is owed - the figure above is printed from the
                // order, not from the case - so the label contradicted the amount on the
                // same line. The shapes that produce it are movers of the case's refund
                // status that leave the order alone: the settle at case-decision.ts:805
                // (provider already refunded, or a hand payout already on the ledger)
                // leaves the case manual_settled with refundOwedMinor untouched, and the
                // lost-chargeback close at :674 does the same with the cap released.
                //
                // What is true is that no case is waiting on it and the money is read on
                // the order, which is where the case history and the refund live. So the
                // label says the fact and points at the only place a person can look,
                // rather than claiming an outcome nothing recorded.
                <>
                  <span className="text-xs text-gray-500">No case is waiting on this</span>
                  <Link
                    href={`/order/${row.id}`}
                    className="inline-flex items-center rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                  >
                    Open the order
                  </Link>
                </>
              ) : null}
            </div>
          </li>
        );
      })
    )}
  </ul>
);

export default RefundsTable;

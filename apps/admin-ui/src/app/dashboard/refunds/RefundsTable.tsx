// The queue's table, as a plain component so it can be rendered and read
// without a browser: the page fetches, this draws.

import React from "react";
import Link from "next/link";
import { orderReferenceOf } from "@packages/utils/order-number";
import { formatEgp } from "../../../utils/format-currency";
import {
  refundOutstanding,
  refundReason,
  settleActionLabel,
  waitedFor,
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
}: {
  rows: RefundQueueRow[];
  loading?: boolean;
  error?: string;
  onSettle?: (
    id: string,
    refundStatus?: string | null,
    settleKind?: RefundQueueRow["settleKind"],
  ) => void;
  settling?: string;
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
              {row.refundNote && !row.handPayoutBlocked && (
                <p className="mt-1 text-xs text-gray-500 break-words">{row.refundNote}</p>
              )}
            </div>
            {/* One column below `lg`, and this block is the right-hand column only where
                there are two: in one column it is the full width of the card, so
                right-aligned nowrap lines overflow to the left and the card clips their
                beginnings - "ast attempt not attempted yet", and a money line missing its
                start on the figure this queue exists to show. Below `lg` it reads as a
                left-aligned paragraph that wraps; from `lg` up it is the column it was. */}
            <div className="flex shrink-0 flex-col items-start gap-1 text-left lg:items-end lg:text-right">
              {row.handPayoutBlocked ? (
                // The figure is the invitation. On a row the bank has already
                // refunded there is nothing to send, so the cell says what happened
                // instead of naming an amount to pay.
                <div className="text-gray-600 whitespace-normal lg:whitespace-nowrap">
                  {row.handPayoutBlockedLost ? "Taken back by the bank" : "In a chargeback dispute"}
                </div>
              ) : row.settleThroughCase ? (
                <div className="text-gray-600 whitespace-normal lg:whitespace-nowrap">Paid by the provider</div>
              ) : owed === null ? (
                <div className="text-gray-600 whitespace-normal lg:whitespace-nowrap">No amount recorded</div>
              ) : owed > 0 ? (
                <div className="whitespace-normal lg:whitespace-nowrap">
                  <span className="mr-1 text-xs text-gray-500">still owed</span>
                  <span className="font-semibold">{formatEgp(owed)}</span>
                  {/* The cap it is out of starts its own line below lg rather than
                      wrapping mid-figure ("of 251.00" / "EGP"): the two numbers read as two
                      numbers, and from lg up the line is one line again. */}
                  <span className="block text-xs text-gray-500 lg:ml-1 lg:inline">
                    of {formatEgp(Number(row.total ?? 0))}
                  </span>
                </div>
              ) : (
                <div className="text-gray-600 whitespace-normal lg:whitespace-nowrap">Nothing left to refund</div>
              )}
              <div className="text-xs text-gray-500 whitespace-normal lg:whitespace-nowrap">
                {/* The row's own creation is the floor: an attempt dated before the order is a
                    default, not an attempt, and printing its distance read "2538 days ago" on a
                    row nothing had tried. */}
                last attempt {waitedFor(row.refundLastAttemptAt, row.createdAt)}
                {typeof row.refundAttempts === "number" && row.refundAttempts > 0
                  ? ` \u00b7 ${row.refundAttempts} ${row.refundAttempts === 1 ? "attempt" : "attempts"}`
                  : ""}
              </div>
              {row.handPayoutBlocked ? (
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
              ) : row.canSettle ? (
                onSettle && (
                  <button
                    onClick={() => onSettle(row.id, row.refundStatus, row.settleKind)}
                    disabled={settling === row.id}
                    className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                  >
                    {settling === row.id ? "Recording..." : settleActionLabel(row.settleKind)}
                  </button>
                )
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

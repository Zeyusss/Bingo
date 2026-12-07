// The queue's table, as a plain component so it can be rendered and read
// without a browser: the page fetches, this draws.

import React from "react";
import Link from "next/link";
import { formatEgp } from "../../../utils/format-currency";
import {
  refundOutstanding,
  refundReason,
  waitedFor,
  type RefundQueueRow,
} from "../../../utils/refund-queue";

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
  onSettle?: (id: string, refundStatus?: string | null) => void;
  settling?: string;
}) => (
  <table className="w-full text-left text-sm">
    <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
      <tr>
        <th className="px-4 py-3">Order</th>
        <th className="px-4 py-3">Buyer</th>
        <th className="px-4 py-3">Shop</th>
        <th className="px-4 py-3">Still owed</th>
        <th className="px-4 py-3">Why it needs a person</th>
        <th className="px-4 py-3">Last attempt</th>
        <th className="px-4 py-3 sticky right-0 bg-gray-50 drop-shadow-[-14px_0_8px_rgba(0,0,0,0.25)]">Settle</th>
      </tr>
    </thead>
    <tbody>
      {loading ? (
        <tr>
          <td colSpan={7} className="px-4 py-8 text-center text-gray-500">
            Reading the queue...
          </td>
        </tr>
      ) : rows.length === 0 ? (
        <tr>
          <td colSpan={7} className="px-4 py-8 text-center text-gray-500">
            {error
              ? "Nothing is shown because the queue could not be read."
              : "No refund needs a person right now."}
          </td>
        </tr>
      ) : (
        rows.map((row) => {
          // null means nobody recorded what to send - different from nothing owed.
          const owed = refundOutstanding(row);
          return (
          <tr key={row.id} className="border-t border-gray-100 align-top">
            <td className="px-4 py-3">
              <Link
                href={`/order/${row.id}`}
                className="font-medium text-blue-600 underline hover:text-blue-700"
              >
                #{String(row.id).slice(-8)}
              </Link>
              <div className="text-xs text-gray-500 mt-1">{row.status ?? ""}</div>
            </td>
            <td className="px-4 py-3">
              <div>{row.user?.name || "Buyer"}</div>
              {/* A long address must wrap, not push the whole page sideways. */}
              <div className="text-xs text-gray-500 break-all">{row.user?.email || ""}</div>
            </td>
            <td className="px-4 py-3">{row.shop?.name || ""}</td>
            <td className="px-4 py-3">
              {/* Three states, not two: an amount to send, nothing left, and no
                  amount recorded - which is a queued row nobody can price, not a
                  row that is finished. */}
              {row.settleThroughCase ? (
                <div className="text-gray-600 whitespace-nowrap">Paid by the provider</div>
              ) : owed === null ? (
                <div className="text-gray-600 whitespace-nowrap">No amount recorded</div>
              ) : owed > 0 ? (
                <>
                  <div className="font-semibold whitespace-nowrap">{formatEgp(owed)}</div>
                  <div className="text-xs text-gray-500 whitespace-nowrap">
                    of {formatEgp(Number(row.total ?? 0))}
                  </div>
                </>
              ) : (
                <div className="text-gray-600 whitespace-nowrap">Nothing left to refund</div>
              )}
            </td>
            {/* A minimum width, not only a maximum: with only max-w-md the
                column squeezed to ~130px and one sentence stacked over eight
                lines. The table scrolls inside its wrapper instead. */}
            <td className="px-4 py-3 min-w-[16rem] max-w-md">
              <div>{refundReason(row)}</div>
              {row.refundNote && (
                <div className="text-xs text-gray-500 mt-1 break-all">
                  {row.refundNote}
                </div>
              )}
            </td>
            <td className="px-4 py-3 whitespace-nowrap">
              {waitedFor(row.refundLastAttemptAt)}
              {typeof row.refundAttempts === "number" && row.refundAttempts > 0 && (
                <div className="text-xs text-gray-500">
                  {row.refundAttempts} {row.refundAttempts === 1 ? "attempt" : "attempts"}
                </div>
              )}
            </td>
            <td className="px-4 py-3 whitespace-nowrap sticky right-0 bg-white drop-shadow-[-14px_0_8px_rgba(0,0,0,0.25)]">
              {/* The server says which rows a person can settle: a manual one,
                  and a pending one the retry job has stopped retrying. A
                  "manual_pending" refund is a case decision's own state, and
                  settling it here would leave the case waiting with no ledger
                  row. */}
              {row.settleThroughCase ? (
                // The same weight as the settle button beside it: this row needs
                // more of a person's attention than the ones they can settle here,
                // and plain text next to a bordered button reads as less of an
                // action rather than more.
                <Link
                  href={`/order/${row.id}`}
                  className="inline-flex items-center rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                >
                  Open the case
                </Link>
              ) : row.canSettle ? (
                onSettle && (
                  <button
                    onClick={() => onSettle(row.id, row.refundStatus)}
                    disabled={settling === row.id}
                    className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                  >
                    {settling === row.id ? "Recording..." : "Mark settled"}
                  </button>
                )
              ) : row.refundStatus === "manual_pending" ? (
                <span className="text-xs text-gray-500">Settled through the case</span>
              ) : null}
            </td>
          </tr>
          );
        })
      )}
    </tbody>
  </table>
);

export default RefundsTable;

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
}: {
  rows: RefundQueueRow[];
  loading?: boolean;
  error?: string;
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
      </tr>
    </thead>
    <tbody>
      {loading ? (
        <tr>
          <td colSpan={6} className="px-4 py-8 text-center text-gray-500">
            Reading the queue...
          </td>
        </tr>
      ) : rows.length === 0 ? (
        <tr>
          <td colSpan={6} className="px-4 py-8 text-center text-gray-500">
            {error
              ? "Nothing is shown because the queue could not be read."
              : "No refund needs a person right now."}
          </td>
        </tr>
      ) : (
        rows.map((row) => (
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
              <div className="text-xs text-gray-500">{row.user?.email || ""}</div>
            </td>
            <td className="px-4 py-3">{row.shop?.name || ""}</td>
            <td className="px-4 py-3">
              <div className="font-semibold">{formatEgp(refundOutstanding(row))}</div>
              <div className="text-xs text-gray-500">
                of {formatEgp(Number(row.totalAmount ?? 0))}
              </div>
            </td>
            <td className="px-4 py-3 max-w-md">
              <div>{refundReason(row)}</div>
              {row.refundError && (
                <div className="text-xs text-gray-500 mt-1 break-words">
                  Provider said: {row.refundError}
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
          </tr>
        ))
      )}
    </tbody>
  </table>
);

export default RefundsTable;

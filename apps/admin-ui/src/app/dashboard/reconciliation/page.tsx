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
import { isCashOnDelivery } from "@packages/utils/payment-method";
import { DEFAULT_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { AlertTriangle, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";

const PAGE_SIZE = 20;

export type ReconciliationQueueRow = {
  id: string;
  status: string;
  total: number;
  paymentMethod?: string | null;
  needsReconciliationAt: string;
  reconciliationReason?: string | null;
  createdAt: string;
  user?: { id: string; name: string } | null;
  shop?: { id: string; name: string } | null;
};

const money = (value: number) =>
  new Intl.NumberFormat("en-EG", { style: "currency", currency: "EGP" }).format(Number(value ?? 0));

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
const ownReason = (reason?: string | null) => {
  const trimmed = (reason ?? "").trim();
  if (!trimmed) return "";
  return trimmed === DEFAULT_RECONCILIATION_REASON ? "" : trimmed;
};

// How long the order has been waiting. The queue is oldest first, so this is the
// number that says which row to look at next.
// One unit per row, and the same three across the column: 12m, 7h, 2d. It used to
// say "7 h" above "2 days", which reads as two different kinds of number.
const waitingFor = (stamp: string) => {
  const ms = Date.now() - new Date(stamp).getTime();
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

const ReconciliationQueuePage = () => {
  const [rows, setRows] = useState<ReconciliationQueueRow[]>([]);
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
  const clear = async (row: ReconciliationQueueRow) => {
    const reason = window.prompt(
      `Why is order ${row.id.slice(-6)} being completed?\n\nThis is recorded on the order and shown to whoever reads it next. The units are checked again before anything is completed.`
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
      setNotice(res.data?.message || "Order completed and the reconciliation stamp cleared.");
      await load(page);
    } catch (err: any) {
      // The 409s are the useful answers here - units still gone, the order moved
      // on, no buyer recorded, no stamp left - so the route's own words are what
      // the operator sees.
      setClearError(
        err?.response?.data?.message ||
          "The order could not be completed. Nothing was changed; reload before trying again."
      );
    } finally {
      setClearing("");
    }
  };

  return (
    <div className="p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Orders needing reconciliation</h1>
          <p className="mt-1 text-sm text-gray-600 max-w-3xl">
            A payment landed on these orders after their stock had been released, so they were
            never completed and nothing automatic will touch them. Each one needs a person to
            decide: complete it from the units that are available now, or refund it from the order.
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
          <div className="mt-6 overflow-x-auto rounded-xl border border-gray-200 bg-white">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-left text-gray-600">
                <tr>
                  <th className="px-4 py-3 font-medium">Order</th>
                  <th className="px-4 py-3 font-medium">Buyer</th>
                  <th className="px-4 py-3 font-medium">Shop</th>
                  <th className="px-4 py-3 font-medium">Total</th>
                  <th className="px-4 py-3 font-medium">Method</th>
                  <th className="px-4 py-3 font-medium">Waiting</th>
                  <th className="px-4 py-3 font-medium"></th>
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
                        {/* The 409 for a refused completion says "refund it from the
                            order", so the order has to be one click away. */}
                        <Link
                          href={`/order/${row.id}`}
                          className="font-mono text-xs text-blue-700 hover:underline"
                        >
                          {row.id.slice(-6)}
                        </Link>
                        {ownReason(row.reconciliationReason) && (
                          <div className="mt-1 max-w-xs text-xs text-gray-500">
                            {ownReason(row.reconciliationReason)}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3">{row.user?.name ?? "No buyer recorded"}</td>
                      <td className="px-4 py-3">{row.shop?.name ?? "-"}</td>
                      <td className="px-4 py-3">{money(row.total)}</td>
                      <td className="px-4 py-3">{methodLabel(row.paymentMethod)}</td>
                      <td className="px-4 py-3">{waitingFor(row.needsReconciliationAt)}</td>
                      <td className="px-4 py-3 text-right">
                        <button
                          onClick={() => void clear(row)}
                          disabled={clearing === row.id}
                          className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-black disabled:opacity-50"
                        >
                          <AlertTriangle size={14} />
                          {clearing === row.id ? "Completing..." : "Complete order"}
                        </button>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>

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
    </div>
  );
};

export default ReconciliationQueuePage;

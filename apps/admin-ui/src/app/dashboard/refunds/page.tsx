"use client";

// The refunds that need a person.
//
// A refund the payment provider could not settle was visible only as a
// notification that scrolled away: nothing in this dashboard read
// refundStatus, so there was no list, no filter and no queue to work from.
// This is that queue. It is read-only on purpose: the money is moved from the
// order itself, so this screen cannot become a second place that refunds.

import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import RefundsTable from "./RefundsTable";
import type { RefundQueueRow } from "../../../utils/refund-queue";

const PAGE_SIZE = 20;

const RefundsNeedingAttentionPage = () => {
  const [rows, setRows] = useState<RefundQueueRow[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async (wantedPage: number) => {
    setLoading(true);
    setError("");
    try {
      const res = await axiosInstance.get(
        `/order/api/admin-refunds-needing-attention?page=${wantedPage}&limit=${PAGE_SIZE}`
      );
      setRows(Array.isArray(res.data?.orders) ? res.data.orders : []);
      setTotal(Number(res.data?.total ?? 0));
      setTotalPages(Math.max(1, Number(res.data?.totalPages ?? 1)));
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

  return (
    <div className="w-full p-6">
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Refunds needing a person</h1>
          <p className="text-sm text-gray-600 mt-1">
            Refunds the payment provider could not send, hand refunds that were started and not
            finished, and refunds whose automatic retries have stopped helping. Oldest first.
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

      <div className="rounded-lg border border-gray-200 bg-white shadow-sm">
        <RefundsTable rows={rows} loading={loading} error={error} />
      </div>

      <div className="mt-4 flex items-center justify-between text-sm text-gray-600">
        <span>
          {total} {total === 1 ? "refund needs" : "refunds need"} a person
        </span>
        <div className="flex items-center gap-2">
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

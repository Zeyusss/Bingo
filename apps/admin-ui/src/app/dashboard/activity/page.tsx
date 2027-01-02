"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { readStateHasAnswer, readStateOf } from "@packages/utils/query-read-state";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { formatMoment } from "@packages/utils/date";

// Every admin action, on one page, filterable by the admin who took it.
//
// The trail itself already exists: `auditAdminAction` writes a row for thirty-one handlers across the
// admin service, the withdrawals switch writes its own inside the transaction that moves the setting,
// and the order service writes the money decisions through the same shared vocabulary. What did not
// exist was a reader. An operator could not answer "what did this admin do" without opening the
// collection by hand, which is the question the trail was built to answer - admins can see each
// other's decisions, and an admin who can show what they did is protected by it.
//
// This is not the per-request history. A withdrawal's own screen shows who approved and who paid that
// one request; this page shows everything, from everywhere, newest first.
//
// The empty arm asks the read's status rather than a boolean. `isLoading` is `isPending && isFetching`,
// so it is false for a read that has been paused with nothing behind it, and the empty sentence would
// then state that no admin action matches when nothing has been read at all - the worst claim available
// on the one page whose job is to be trustworthy about what happened. A read that has not answered says
// so in the waiting voice; only an answer that came back empty prints the sentence.
type AuditLog = {
  id: string;
  actorType: string;
  actorId?: string | null;
  shopId?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  targetLabel?: string | null;
  metadata?: Record<string, unknown> | null;
  requestId?: string | null;
  createdAt: string;
};

type Page = { logs: AuditLog[]; pagination: { total: number; page: number; limit: number; totalPages: number } };

const PAGE_SIZE = 25;

/** The metadata a row carries, as one line. It holds ids, numbers and fixed words only. */
const metadataLine = (metadata: AuditLog["metadata"]): string | null => {
  if (!metadata) return null;
  const parts = Object.entries(metadata)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`);
  return parts.length > 0 ? parts.join(" · ") : null;
};

export default function AdminActivityPage() {
  const [actorId, setActorId] = useState("");
  const [action, setAction] = useState("");
  const [actorType, setActorType] = useState("");
  const [page, setPage] = useState(1);

  const params = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
  if (actorId.trim()) params.set("actorId", actorId.trim());
  if (action.trim()) params.set("action", action.trim());
  if (actorType) params.set("actorType", actorType);

  const activity = useQuery<Page>({
    queryKey: ["admin-activity", params.toString()],
    queryFn: async () => {
      const res = await axiosInstance.get(`/admin/api/audit-logs?${params.toString()}`);
      return {
        logs: (res.data?.logs ?? []) as AuditLog[],
        pagination: res.data?.pagination ?? { total: 0, page: 1, limit: PAGE_SIZE, totalPages: 1 },
      };
    },
  });

  const rows = activity.data?.logs ?? [];
  const pagination = activity.data?.pagination;

  // What the read has answered, asked once: paused and reading are not an empty trail.
  const readState = readStateOf(
    {
      isPending: activity.isPending,
      isLoading: activity.isLoading,
      isError: activity.isError,
      fetchStatus: activity.fetchStatus,
      data: activity.data,
    },
    (payload) => !((payload as Page | undefined)?.logs?.length),
  );

  return (
    <div className="w-full p-4 md:p-6">
      <div className="mb-4">
        <h1 className="text-xl font-semibold text-gray-900">Admin activity</h1>
        <p className="mt-1 max-w-3xl text-sm text-gray-500">
          Every action an admin took, newest first, with who took it, what it was and what it was
          about. Filter by the admin&apos;s id to read one person&apos;s record.
        </p>
      </div>

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <label className="text-xs text-gray-500">
          <span className="block mb-1">Admin id</span>
          <input
            value={actorId}
            onChange={(event) => {
              setActorId(event.target.value);
              setPage(1);
            }}
            placeholder="the actorId on the row"
            className="w-64 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-900"
          />
        </label>
        <label className="text-xs text-gray-500">
          <span className="block mb-1">Action</span>
          <input
            value={action}
            onChange={(event) => {
              setAction(event.target.value);
              setPage(1);
            }}
            placeholder="seller.block, withdrawal.pay, ..."
            className="w-64 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-900"
          />
        </label>
        <label className="text-xs text-gray-500">
          <span className="block mb-1">Who acted</span>
          <select
            value={actorType}
            onChange={(event) => {
              setActorType(event.target.value);
              setPage(1);
            }}
            className="rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-900"
          >
            <option value="">Any</option>
            <option value="admin">An admin</option>
            <option value="seller">A seller</option>
          </select>
        </label>
        {pagination && readStateHasAnswer(readState) ? (
          <p className="ml-auto text-xs text-gray-500">
            {pagination.total} row(s), page {pagination.page} of {pagination.totalPages}
          </p>
        ) : null}
      </div>

      {!readStateHasAnswer(readState) ? (
        readState === "failed" ? (
          <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            The trail could not be read just now. This page shows nothing rather than an empty trail.
          </p>
        ) : (
          <p className="text-sm text-gray-500">
            {readState === "paused"
              ? "The trail has not been read yet, so this page cannot say whether any action matches. It will fill in when the read answers."
              : "Reading the trail…"}
          </p>
        )
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-500">No row matches these filters.</p>
      ) : (
        <div className="overflow-hidden rounded-xl border border-gray-200">
          <table className="w-full table-fixed">
            <thead className="bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
              <tr>
                <th className="px-4 py-3 font-medium">When</th>
                <th className="px-4 py-3 font-medium">Action</th>
                <th className="px-4 py-3 font-medium">Who</th>
                <th className="px-4 py-3 font-medium">About</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-t border-gray-100 align-top text-sm">
                  <td className="px-4 py-3 text-gray-600">
                    {row.createdAt ? formatMoment(row.createdAt) : "—"}
                  </td>
                  <td className="px-4 py-3 font-medium text-gray-900">
                    {row.action}
                    {metadataLine(row.metadata) ? (
                      <span className="mt-1 block text-xs font-normal text-gray-500">
                        {metadataLine(row.metadata)}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-4 py-3 text-gray-600">
                    {row.actorType}
                    {row.actorId ? <span className="block text-xs text-gray-400">{row.actorId}</span> : null}
                  </td>
                  <td className="px-4 py-3 text-gray-600">
                    {row.targetType}
                    {row.targetId ? <span className="block text-xs text-gray-400">{row.targetId}</span> : null}
                    {row.targetLabel ? (
                      <span className="block text-xs text-gray-400">{row.targetLabel}</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pagination && readStateHasAnswer(readState) && pagination.totalPages > 1 ? (
        <div className="mt-4 flex items-center gap-3">
          <button
            type="button"
            onClick={() => setPage((current) => Math.max(1, current - 1))}
            disabled={pagination.page <= 1 || activity.isFetching}
            className="rounded-lg px-3 py-2 text-sm text-gray-600 ring-1 ring-gray-200 disabled:opacity-40"
          >
            Previous
          </button>
          <button
            type="button"
            onClick={() => setPage((current) => Math.min(pagination.totalPages, current + 1))}
            disabled={pagination.page >= pagination.totalPages || activity.isFetching}
            className="rounded-lg px-3 py-2 text-sm text-gray-600 ring-1 ring-gray-200 disabled:opacity-40"
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  );
}

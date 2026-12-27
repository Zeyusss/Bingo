"use client";

// The cases nobody has decided yet.
//
// A buyer who says an order never arrived, or arrived damaged, opens a case, and
// the case then sits at `open` or `awaiting_seller` until a person decides it. The
// sweep hands those to an admin when the seller's clock runs out, and until this
// screen existed the hand-off was one notification with no list behind it: an admin
// who missed the notice had no way to find the case again, and the notification's
// own link went to the orders list, which carries no case at all.
//
// The route behind this page has existed the whole time - GET /order/api/cases,
// which pages the undecided cases and nothing else - and no screen called it. This
// is that screen: a list, and a way into the order where the case is read and
// decided. Nothing here decides anything, and nothing here writes.
//
// The order of the rows is the route's, not this page's: it pages by the seller's
// deadline and then by when the case opened, so the case nearest its clock comes
// first. Re-sorting one page in the browser would make page 2 disagree with page 1,
// so the row shows both times instead and the header says which order this is.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { clampPage } from "@packages/utils/list-page";
import { orderReferenceOf } from "@packages/utils/order-number";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import UnreadableCasesPanel from "./UnreadableCasesPanel";
import {
  UNDECIDED_CASE_STATES,
  ago,
  caseStateWord,
  caseTypeWord,
  isUndecidedCase,
  caseFreezeCell,
  sellerAnsweredCell,
  sellerClockCell,
} from "apps/admin-ui/src/utils/case-words";

const PAGE_SIZE = 20;

export type CaseQueueRow = {
  id: string;
  orderId: string;
  // The number the buyer's page prints, sent beside the id by the route for exactly this. Absent
  // on a case whose order was written before the numbers existed, and the reference falls back to
  // the shared six characters rather than printing nothing.
  orderNumber?: string | null;
  userId?: string | null;
  shopId?: string | null;
  status?: string | null;
  // not_received | damaged | not_as_described | other
  type?: string | null;
  openedAt: string;
  adminRequestAt?: string | null;
  adminRequestDueAt?: string | null;
  sellerAnsweredAt?: string | null;
  sellerMessagedAt?: string | null;
  escalatedAt?: string | null;
  decidedAt?: string | null;
  // The case that holds this case's order, when it is not this one. Absent on an endpoint
  // that predates it, which prints nothing rather than a wrong answer.
  heldByAnotherCaseId?: string | null;
};

/**
 * A case record on this page that the database could not hand over.
 *
 * It is not a row: a document that will not convert cannot be read, so nothing here can decide it,
 * and the route leaves it out of `cases` rather than answering the whole page as unreadable. The
 * sentence is the server's, and it names the case, the field and the value that is stored, because
 * a name without the reason sends a person looking in the wrong place.
 */
export type UnreadableCase = { id: string; message: string };

/** The opened date, short: the column's other numbers are already relative. */
const openedOn = (stamp?: string | null): string => {
  if (!stamp) return "";
  const at = new Date(stamp);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
};

const CasesQueuePage = () => {
  const [rows, setRows] = useState<CaseQueueRow[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [unreadable, setUnreadable] = useState<UnreadableCase[]>([]);

  const load = useCallback(async (nextPage: number) => {
    setLoading(true);
    setError("");
    try {
      const res = await axiosInstance.get(
        `/order/api/cases?status=${UNDECIDED_CASE_STATES.join(",")}&page=${nextPage}&limit=${PAGE_SIZE}`
      );
      const cases: CaseQueueRow[] = Array.isArray(res?.data?.cases) ? res.data.cases : [];
      setRows(cases.filter(isUndecidedCase));
      // The records the route could not read. Absent is an older answer and reads as none; a screen
      // that invented rows for them would be deciding on a document nobody read.
      setUnreadable(Array.isArray(res?.data?.unreadable) ? res.data.unreadable : []);
      const pages = Math.max(1, Number(res?.data?.totalPages ?? 1));
      setTotalPages(pages);
      setTotal(Number(res?.data?.total ?? cases.length));
      clampPage(nextPage, pages, setPage);
    } catch (err: any) {
      // The route's own words when it has any: "could not be read" is not a
      // diagnosis, and an admin who is told nothing cannot tell a wrong page from
      // an empty queue.
      setError(
        err?.response?.data?.message ||
          "The cases could not be read. Nothing has been changed; reload before working from this list."
      );
      setRows([]);
      // A failed read says nothing about which records were unreadable, so the block goes with the
      // rows: leaving the last answer's names on screen beside a failure would describe a page that
      // was not read this time.
      setUnreadable([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(page);
  }, [load, page]);

  // What this read has told the page, in the three answers axios can produce: a request in
  // flight, a request that failed, and an answer. There is no fourth, which is why
  // `readStateOf` (packages/utils/query-read-state) does not fit here - it asks a react-query
  // result for `status` and `fetchStatus`, and a page holding a `loading` boolean and an
  // `error` string has neither to give it. The predicate is the right rule; the shape is not
  // this page's, and fabricating a `fetchStatus` to reach it would be inventing a state the
  // request cannot be in.
  //
  // The distinction is what the count below was missing: `total` starts at zero and is only
  // written by an answer, so printing it while reading or after a failure states a fact the
  // read has not earned.
  const readState: "reading" | "failed" | "answered" = loading ? "reading" : error ? "failed" : "answered";

  return (
    <div className="p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Cases waiting on a decision</h1>
          <p className="mt-1 text-sm text-gray-600 max-w-3xl">
            A buyer who says an order never arrived, or arrived damaged, opens a case, and it
            stays here until a person decides it. Each row links to the order, where the case is
            read and decided. Sorted by the seller&apos;s deadline, soonest first.
          </p>
        </div>
        <button
          onClick={() => void load(page)}
          className="inline-flex items-center gap-2 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
        >
          <RefreshCw size={16} /> Refresh
        </button>
      </div>

      {readState === "answered" && unreadable.length > 0 ? (
        // Above the table, because it is a fact about this page of the queue and not an appendix to
        // it: a record left out of the list with nothing said is a case nobody decides, and the
        // empty state below must not be able to claim the queue is clean while this is non-empty.
        <section className="mt-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
          <h2 className="text-sm font-semibold text-amber-900">
            {unreadable.length === 1
              ? "A case on this page could not be read"
              : `${unreadable.length} cases on this page could not be read`}
          </h2>
          <p className="mt-1 text-sm text-amber-900">
            These records are not in the list below, and nothing can be decided from them until they
            are repaired. They are named here so they are not missed.
          </p>
          <ul className="mt-2 space-y-1">
            {unreadable.map((document) => (
              <li key={document.id} className="text-sm text-amber-900">
                {document.message}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {readState === "failed" ? (
        // Its own state rather than a row inside the table. A failed read has no rows, no count
        // and no page, and a sentence printed inside an empty table's body reads as an empty
        // queue that happens to carry a message - which is what an operator saw before this:
        // "Reading the queue..." or a red line, with "0 cases waiting" and "Page 1 of 1"
        // underneath a list that was never read.
        <section className="mt-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3">
          <h2 className="text-sm font-semibold text-red-900">The queue could not be read</h2>
          <p className="mt-1 text-sm text-red-900">{error}</p>
          <p className="mt-1 text-sm text-red-900">
            No count is shown, because nothing was read: how many cases are waiting is unknown from
            this page until a read answers.
          </p>
        </section>
      ) : readState === "answered" && rows.length === 0 && unreadable.length === 0 ? (
        <div className="mt-6 rounded-xl border border-gray-200 bg-white px-6 py-12 text-center text-sm text-gray-600">
          No case is waiting on a decision.
        </div>
      ) : (
        <>
          <div className="mt-6 overflow-x-auto rounded-xl border border-gray-200 bg-white">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-left text-gray-600">
                <tr>
                  <th className="px-4 py-3 font-medium">Order</th>
                  <th className="px-4 py-3 font-medium">Buyer</th>
                  <th className="px-4 py-3 font-medium">Seller</th>
                  <th className="px-4 py-3 font-medium">Case</th>
                  <th className="px-4 py-3 font-medium">Waiting</th>
                  <th className="px-4 py-3 font-medium">Seller</th>
                  <th className="px-4 py-3 font-medium"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {readState === "reading" && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-gray-500">
                      Reading the queue...
                    </td>
                  </tr>
                )}
                {!loading && !error && rows.length === 0 && unreadable.length > 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-gray-600">
                      No readable case on this page.
                    </td>
                  </tr>
                )}
                {readState === "answered" &&
                  rows.map((row) => (
                    <tr key={row.id}>
                      <td className="px-4 py-3">
                        {/* The order is the way in: the case is read and decided on the order, not
                            here. It is named by the number the buyer's page prints and support
                            searches by - the route sends it beside the id for exactly this - and
                            the id stays on hover and in the address bar after the click. */}
                        <Link
                          href={`/order/${row.orderId}`}
                          title={row.orderId}
                          className="font-mono text-xs text-blue-700 hover:underline"
                        >
                          {orderReferenceOf({ id: String(row.orderId ?? ""), orderNumber: row.orderNumber })}
                        </Link>
                        <div className="mt-0.5 whitespace-nowrap text-xs text-gray-500">
                          Opened {openedOn(row.openedAt)}
                        </div>
                      </td>
                      {/* The route answers the case's own row, which carries the buyer's
                          and the shop's id and not their names: this page has no second
                          request to join them, and a column that printed nothing would
                          read as "no buyer". The ids identify the row for support, and
                          the names are on the order the link opens. */}
                      <td className="max-w-[9rem] truncate px-4 py-3 font-mono text-xs" title={row.userId ?? ""}>
                        {row.userId ? String(row.userId).slice(-6) : "Not recorded"}
                      </td>
                      <td className="max-w-[9rem] truncate px-4 py-3 font-mono text-xs" title={row.shopId ?? ""}>
                        {row.shopId ? String(row.shopId).slice(-6) : "Not recorded"}
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-gray-900">{caseStateWord(row.status)}</div>
                        <div className="mt-0.5 whitespace-nowrap text-xs text-gray-500">
                          {caseTypeWord(row.type)}
                        </div>
                        {/* Only a case that can never take its mark gets a line here, and
                            the line names the case that holds it, because that is the row a
                            person has to go and decide. */}
                        {caseFreezeCell(row) && (
                          <div className="mt-0.5 whitespace-nowrap text-xs font-medium text-amber-700">
                            {caseFreezeCell(row)}
                          </div>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <div className="font-medium text-gray-900">
                          {row.openedAt ? `${ago(row.openedAt)}` : "-"}
                        </div>
                        <div className="mt-0.5 text-xs text-gray-500">{sellerClockCell(row)}</div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-gray-700">
                        {sellerAnsweredCell(row)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Link
                          href={`/order/${row.orderId}`}
                          className="inline-flex items-center rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                        >
                          Open the case
                        </Link>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>

          {/* The count and the page number are claims about the queue, so they render on the same
              term the empty sentence does: an answer. `total` is zero until one arrives, and a zero
              printed over a read that has not answered is a claim about money decisions nobody
              made. */}
          {readState === "answered" ? (
          <div className="mt-4 flex items-center justify-between text-sm text-gray-600">
            <span>
              {total} case{total === 1 ? "" : "s"} waiting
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
          ) : null}
        </>
      )}

      {/* The cases the sweep could not read. They are not in the queue above - a document that will not
          convert is not a decision waiting to be made - so the screen that lists undecided cases is
          also where the records that could not be read are shown, and where a repair is recorded. */}
      <UnreadableCasesPanel />
    </div>
  );
};

export default CasesQueuePage;

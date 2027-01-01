"use client";

// The seller's side of a help request (row 484).
//
// The notification that tells a seller about a request points here, because the
// order list it used to point at had nowhere to answer. Each row is one ask: what
// went wrong, in the buyer's words, the order it is about, and the two answers.
// Declining is an answer, so it is a button, not an absence of one: silence and
// refusal must not look the same to the buyer, who is waiting either way.
//
// The list pages (row 494). It used to be one screen of fifty with nothing saying
// there was more, so a shop with a longer queue could not see its oldest requests
// at all - the ones closest to the window printed on each row. The pager says how
// many there are, so a seller knows the screen is a page and not the whole queue.
import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { AlertCircle, CheckCircle, Clock, MessageSquare } from "lucide-react";
import enhancedAxiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { toastErrorOnce } from "apps/seller-ui/src/utils/error-toast";
import { refusalSentenceOf } from "apps/seller-ui/src/utils/refusal";

interface HelpRequest {
  id: string;
  orderId: string;
  orderRef: string;
  orderStatus: string | null;
  type: string;
  message: string;
  createdAt: string;
  caseUnlockedAt: string | null;
}

const TYPE_LABELS: Record<string, string> = {
  not_received: "The parcel never arrived",
  damaged: "It arrived damaged",
  not_as_described: "It is not as described",
  other: "Something else is wrong",
};

const formatDate = (value: string | null) => {
  if (!value) return "not set";
  const date = new Date(value);
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${day}/${month}/${date.getFullYear()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

export default function HelpRequestsPage() {
  const router = useRouter();
  const [requests, setRequests] = useState<HelpRequest[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [answering, setAnswering] = useState<string | null>(null);

  const load = async (requestedPage: number = page) => {
    try {
      setLoading(true);
      const response = await enhancedAxiosInstance.get(
        `/order/api/seller/help-requests?page=${requestedPage}`
      );
      const fetched = response.data?.requests ?? [];
      setRequests(fetched);
      // The total is what tells a seller the queue is longer than the page, so a
      // response without one must not quietly read as "this is everything".
      setTotal(Number(response.data?.total ?? 0));
      setTotalPages(Math.max(1, Number(response.data?.totalPages ?? 1)));
      setPage(Number(response.data?.page ?? requestedPage));
      // The same trap from the other direction: rows answered in another tab can
      // leave a page empty while the queue still has some. Stepping back keeps the
      // pager reachable; the empty card then means only that the queue is empty.
      if (fetched.length === 0 && requestedPage > 1 && Number(response.data?.total ?? 0) > 0) {
        setPage(requestedPage - 1);
      }
      setLoadError(null);
    } catch (error: any) {
      // A read that failed says so. An empty list here would read as "nobody
      // needs help", which is the one thing this screen must never say wrongly.
      //
      // The sentence is the shared reader's, not this file's: a raw
      // `data.message || "Try again in a moment"` answers a `RECORD_UNREADABLE` refusal - the
      // middleware's Prisma branch, a retry that cannot clear it - with the retry prompt, because a
      // fallback written for a transient failure is the only sentence a raw reader has. The seller
      // surfaces that answer a failure are enumerated in
      // tests/unit/seller-refusal-surfaces-read-shared.spec.ts, and this page sat outside the cut that
      // converted the four before it (row 4396); it is in that list now. The fallback stays here, so a
      // transient failure still reads as one.
      setLoadError(
        refusalSentenceOf(error, "Could not load your help requests. Try again in a moment.")
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load(page);
  }, [page]);

  const answer = async (request: HelpRequest, choice: "accept" | "decline") => {
    setAnswering(request.id);
    try {
      const response = await enhancedAxiosInstance.post(
        `/order/api/seller/help-requests/${request.id}/answer`,
        { answer: choice }
      );
      const conversationId = response.data?.conversationId;
      const remaining = requests.filter((row) => row.id !== request.id);
      setRequests(remaining);
      // The answered request left the open queue, so the count the pager prints
      // moves with it rather than claiming a row that is no longer waiting.
      setTotal((current) => Math.max(0, current - 1));
      // A page that has just emptied is not an empty queue. The pager renders with
      // the rows, so answering the only card on page two took Previous and Next off
      // the screen with it and left the seller with no way back to the other fifty -
      // a page reload was the only route. Step back instead and let the effect fetch.
      if (remaining.length === 0 && page > 1) setPage(page - 1);
      // Where the answer is, not what the buyer has been told (row 1891). The route writes the
      // answer into the conversation and sends the notice best effort, so "has been told" was a
      // delivery claim the code had not established: when the notice failed, the seller was told
      // the buyer knew and nothing corrected them. Both sentences below are true whether or not
      // the notice lands, and neither weakens into "should have been told".
      //
      // No "we have also sent them a notice" clause until the route reports that it sent one: a
      // clause conditional on a field that does not exist is how "has been told" got here.
      toast.success(
        choice === "accept"
          ? "Your answer is in your chat with the buyer, where they can reply."
          : "Your answer is in your chat with the buyer."
      );
      if (conversationId) {
        router.push(`/dashboard/inbox?conversationId=${conversationId}`);
      }
    } catch (error: any) {
      toastErrorOnce(error, "Could not send your answer. Try again in a moment.");
      // The row may already be answered from another tab; reloading says which.
      load();
    } finally {
      setAnswering(null);
    }
  };

  return (
    <div className="min-h-screen p-6">
      <div className="bg-white border-b border-gray-200 mb-6 shadow-sm rounded-md">
        <div className="px-6 py-4">
          <h1 className="text-2xl font-bold text-gray-900">Help requests</h1>
          {/* The count sits beside the title, not only under the last row: on a long
              queue the pager is thousands of pixels down, so this line is the only
              thing at the top that says the screen is one page of more. It is worded
              the way the pager words it, so a seller reads one sentence about the
              queue and not two. Nothing is said at zero: the empty card already says
              it, and "0 open requests" above that card is a second way of saying the
              same thing. */}
          {!loading && !loadError && total > 0 && (
            <p className="text-sm text-gray-500 mt-1" data-testid="help-requests-count">
              {total} open {total === 1 ? "request" : "requests"}, newest first
            </p>
          )}
          <p className="text-gray-600 mt-2">
            Buyers asking for help with an order. Answering puts a line in your chat with the buyer,
            where they can reply. If you do not answer, the buyer can open a case once their window
            closes.
          </p>
        </div>
      </div>

      {loading ? (
        <div className="bg-white rounded-lg shadow p-12 text-center text-gray-500">Loading…</div>
      ) : loadError ? (
        <div className="bg-red-50 border border-red-200 rounded-lg p-6 text-sm text-red-800" data-testid="help-requests-error">
          <span className="font-medium">Your help requests could not be loaded.</span> {loadError}
        </div>
      ) : requests.length === 0 ? (
        <div className="bg-white rounded-lg shadow p-12 text-center text-gray-500" data-testid="help-requests-empty">
          <MessageSquare className="h-8 w-8 mx-auto mb-3 text-gray-400" />
          No help requests are waiting for an answer.
        </div>
      ) : (
        <div className="space-y-4">
          {requests.map((request) => (
            <div key={request.id} className="bg-white rounded-lg shadow p-6" data-testid="help-request-row">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 text-amber-600" />
                    <span className="text-sm font-semibold text-gray-900">
                      {TYPE_LABELS[request.type] ?? "A problem was reported"}
                    </span>
                    <span className="text-xs text-gray-500">Order {request.orderRef}</span>
                  </div>
                  <p className="mt-2 text-sm text-gray-800 break-words">{request.message}</p>
                  <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-gray-500">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3 w-3" /> Asked {formatDate(request.createdAt)}
                    </span>
                    {request.caseUnlockedAt && (
                      <span>Buyer can open a case after {formatDate(request.caseUnlockedAt)}</span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    onClick={() => answer(request, "accept")}
                    disabled={answering === request.id}
                    className="inline-flex items-center px-3 py-2 rounded text-sm font-medium text-white bg-green-600 hover:bg-green-700 disabled:opacity-50"
                  >
                    <CheckCircle className="h-4 w-4 mr-1" /> I will help
                  </button>
                  <button
                    type="button"
                    onClick={() => answer(request, "decline")}
                    disabled={answering === request.id}
                    className="inline-flex items-center px-3 py-2 rounded text-sm font-medium text-gray-800 bg-gray-100 hover:bg-gray-200 disabled:opacity-50"
                  >
                    Cannot help
                  </button>
                </div>
              </div>
            </div>
          ))}
          {(total > requests.length || page > 1) && (
            <div
              className="flex flex-wrap items-center justify-between gap-3 bg-white rounded-lg shadow px-6 py-4"
              data-testid="help-requests-pager"
            >
              <p className="text-sm text-gray-600">
                Page {page} of {totalPages} · {total} open{" "}
                {total === 1 ? "request" : "requests"}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setPage((current) => Math.max(1, current - 1))}
                  disabled={page <= 1 || loading}
                  className="px-3 py-2 rounded text-sm font-medium text-gray-800 bg-gray-100 hover:bg-gray-200 disabled:bg-transparent disabled:border disabled:border-gray-200 disabled:text-gray-400 disabled:hover:bg-transparent"
                >
                  Previous
                </button>
                <button
                  type="button"
                  onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
                  disabled={page >= totalPages || loading}
                  className="px-3 py-2 rounded text-sm font-medium text-gray-800 bg-gray-100 hover:bg-gray-200 disabled:bg-transparent disabled:border disabled:border-gray-200 disabled:text-gray-400 disabled:hover:bg-transparent"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

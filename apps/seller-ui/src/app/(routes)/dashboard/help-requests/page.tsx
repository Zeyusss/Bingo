"use client";

// The seller's side of a help request (row 484).
//
// The notification that tells a seller about a request points here, because the
// order list it used to point at had nowhere to answer. Each row is one ask: what
// went wrong, in the buyer's words, the order it is about, and the two answers.
// Declining is an answer, so it is a button, not an absence of one: silence and
// refusal must not look the same to the buyer, who is waiting either way.
import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { AlertCircle, CheckCircle, Clock, MessageSquare } from "lucide-react";
import enhancedAxiosInstance from "apps/seller-ui/src/utils/axiosInstance";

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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [answering, setAnswering] = useState<string | null>(null);

  const load = async () => {
    try {
      setLoading(true);
      const response = await enhancedAxiosInstance.get("/order/api/seller/help-requests");
      setRequests(response.data?.requests ?? []);
      setLoadError(null);
    } catch (error: any) {
      // A read that failed says so. An empty list here would read as "nobody
      // needs help", which is the one thing this screen must never say wrongly.
      setLoadError(
        error?.response?.data?.message || "Could not load your help requests. Try again in a moment."
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const answer = async (request: HelpRequest, choice: "accept" | "decline") => {
    setAnswering(request.id);
    try {
      const response = await enhancedAxiosInstance.post(
        `/order/api/seller/help-requests/${request.id}/answer`,
        { answer: choice }
      );
      const conversationId = response.data?.conversationId;
      setRequests((current) => current.filter((row) => row.id !== request.id));
      toast.success(
        choice === "accept"
          ? "The buyer has been told you will help."
          : "The buyer has been told you cannot help with this one."
      );
      if (conversationId) {
        router.push(`/dashboard/inbox?conversationId=${conversationId}`);
      }
    } catch (error: any) {
      toast.error(
        error?.response?.data?.message || "Could not send your answer. Try again in a moment."
      );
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
        </div>
      )}
    </div>
  );
}

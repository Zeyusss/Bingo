"use client";
import React, { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "react-hot-toast";
import {
  ArrowUpRight,
  Banknote,
  Clock3,
  Info,
  Lock,
  Wallet,
  X,
} from "lucide-react";
import axiosInstance from "../../../../utils/axiosInstance";

type Destination = {
  id: string;
  type?: string;
  masked?: string;
  identifierMasked?: string;
  payableAfter?: string | null;
};

type Withdrawal = {
  id: string;
  amountMinor: number;
  currency?: string;
  status: string;
  methodMasked?: string;
  requestedAt?: string;
  decisionNote?: string | null;
  settlementExpectation?: string | null;
};

const STATUS: Record<string, { label: string; className: string }> = {
  pending: { label: "Waiting", className: "bg-amber-50 text-amber-700 ring-amber-200" },
  approved: { label: "Approved", className: "bg-blue-50 text-blue-700 ring-blue-200" },
  paid: { label: "Paid", className: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  declined: { label: "Declined", className: "bg-rose-50 text-rose-700 ring-rose-200" },
  cancelled: { label: "Cancelled", className: "bg-gray-100 text-gray-600 ring-gray-200" },
  // Not "Declined": this one was approved and the bank sent it back. The note beside it says
  // so, and the money is back in the balance above.
  failed: { label: "Payout failed", className: "bg-orange-50 text-orange-700 ring-orange-200" },
};

/**
 * The one bucket that explains an available figure lower than the seller expected.
 *
 * The endpoint already carries every bucket separately, and the page prints two figures and
 * two sentences - the shortfall and the reserved refunds. Neither of those answers "why is
 * this number smaller than what I earned", so this names the bucket that took the most out of
 * it, and names exactly one: two explanations for one number hand the seller the job of
 * working out which one matters.
 *
 * Order is by amount, and a tie is broken by the order a seller can act on. A case's hold
 * wins a tie because nothing else on this page mentions it - the money is frozen by a case
 * the seller cannot see from here - and a payout already made is last because a seller who
 * has been paid is the least likely to be asking where the money went.
 */
export type AvailableBucket = "held" | "awaitingRemittance" | "pendingRelease" | "withdrawn";

export const explainAvailable = (input: {
  heldMinor: number;
  awaitingRemittanceMinor: number;
  pendingReleaseMinor: number;
  withdrawnMinor: number;
}): { bucket: AvailableBucket; amountMinor: number } | null => {
  const candidates = ([
    { bucket: "held", amountMinor: Math.max(0, Math.round(Number(input.heldMinor ?? 0))) },
    {
      bucket: "awaitingRemittance",
      amountMinor: Math.max(0, Math.round(Number(input.awaitingRemittanceMinor ?? 0))),
    },
    {
      bucket: "pendingRelease",
      amountMinor: Math.max(0, Math.round(Number(input.pendingReleaseMinor ?? 0))),
    },
    { bucket: "withdrawn", amountMinor: Math.max(0, Math.round(Number(input.withdrawnMinor ?? 0))) },
  ] as Array<{ bucket: AvailableBucket; amountMinor: number }>).filter((row) => row.amountMinor > 0);
  if (candidates.length === 0) return null;
  // `>` rather than `>=` so the first of two equal amounts wins, which is the order above.
  return candidates.reduce((best, row) => (row.amountMinor > best.amountMinor ? row : best));
};

const availableClauseOf = (
  bucket: AvailableBucket,
  amount: string,
): string => {
  switch (bucket) {
    case "held":
      return `${amount} is on hold while we settle a case on one of your orders. If the case goes your way, it stops being held.`;
    case "awaitingRemittance":
      return `${amount} is cash a courier has not handed over yet. It becomes available once we record the remittance.`;
    case "pendingRelease":
      return `${amount} is earned but not released yet, so it is not part of what you can withdraw today.`;
    case "withdrawn":
      return `${amount} has already been paid out to you.`;
  }
};

const egp = (minor: number, currency = "EGP") =>
  `${(Number(minor || 0) / 100).toLocaleString("en-EG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;

const when = (value?: string) =>
  value
    ? new Date(value).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })
    : "—";

const WithdrawalsPage = () => {
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState("");
  const [destinationId, setDestinationId] = useState("");

  const wallet = useQuery({
    queryKey: ["seller-wallet"],
    queryFn: async () => {
      const res = await axiosInstance.get("/order/api/seller/wallet");
      return res.data?.wallet ?? res.data ?? {};
    },
  });

  // Read-only: nothing on this screen saves a destination. Whoever builds the create form has
  // to invalidate this key after a successful save rather than render the row from the 201
  // body. A create that asks to be the default can be cleared by a concurrent one a moment
  // later - the later request wins, deliberately - so that body is true when it is sent and
  // stale immediately after.
  const destinations = useQuery({
    queryKey: ["seller-payout-destinations"],
    queryFn: async () => {
      const res = await axiosInstance.get("/order/api/seller/payout-destinations");
      return (res.data?.destinations ?? []) as Destination[];
    },
  });

  const requests = useQuery({
    queryKey: ["seller-withdrawals"],
    queryFn: async () => {
      const res = await axiosInstance.get("/order/api/seller/withdrawals");
      return (res.data?.withdrawals ?? []) as Withdrawal[];
    },
  });

  const open = wallet.data?.withdrawalsOpen === true;
  // Already net of what this seller has asked for and nobody has decided: the endpoint does
  // that subtraction once. Subtracting the pending sum again here would offer less than the
  // request route allows, which is the same bug pointing the other way.
  const availableMinor = Number(wallet.data?.availableMinor ?? 0);
  // How far the balance is under zero, in minor units. The endpoint never sends a negative
  // available figure; it sends the shortfall on its own line so the two numbers cannot
  // disagree with the form that offers zero.
  const owedMinor = Number(wallet.data?.owedMinor ?? 0);
  // The seller's share of refunds that are committed but have not settled. Already taken
  // out of `availableMinor` by the endpoint, so this is a figure to explain, never one to
  // subtract again.
  const refundReservedMinor = Number(wallet.data?.refundReservedMinor ?? 0);
  const currency = wallet.data?.currency ?? "EGP";
  // Money a case is holding, which is a bucket of its own rather than a reserved refund: the
  // two are named together below when both are present.
  const heldMinor = Number(wallet.data?.heldMinor ?? 0);
  // One paragraph explains the figure, whatever is in it. A shortfall has the amber sentence,
  // and that is the whole explanation. A reserved refund has the grey one, and when a hold is
  // there as well the two amounts share a single sentence instead of standing beside each
  // other: two paragraphs of the same class about one number read as two explanations of it,
  // and the seller has to work out which one matters. The clause is the third shape, for when
  // neither of those is on screen.
  const availableClause =
    owedMinor > 0 || refundReservedMinor > 0
      ? null
      : explainAvailable({
          heldMinor,
          awaitingRemittanceMinor: Number(wallet.data?.awaitingRemittanceMinor ?? 0),
          pendingReleaseMinor: Number(wallet.data?.pendingReleaseMinor ?? 0),
          withdrawnMinor: Number(wallet.data?.withdrawnMinor ?? 0),
        });

  const liveDestinations = useMemo(
    () => (destinations.data ?? []).filter((row) => row && row.id),
    [destinations.data],
  );
  const selected = destinationId || liveDestinations[0]?.id || "";
  const amountMinor = Math.round(Number(amount.replace(/[^\d.]/g, "")) * 100) || 0;
  const tooMuch = amountMinor > availableMinor;

  const ask = useMutation({
    mutationFn: async () => {
      const res = await axiosInstance.post("/order/api/seller/withdrawals", {
        methodId: selected,
        amountMinor,
        idempotencyKey:
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `wd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      });
      return res.data;
    },
    onSuccess: () => {
      toast.success("Request sent. It appears below as Waiting.");
      setAmount("");
      queryClient.invalidateQueries({ queryKey: ["seller-withdrawals"] });
      queryClient.invalidateQueries({ queryKey: ["seller-wallet"] });
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message ?? "The request was not sent.");
    },
  });

  const cancel = useMutation({
    mutationFn: async (id: string) => {
      const res = await axiosInstance.post(`/order/api/seller/withdrawals/${id}/cancel`);
      return res.data;
    },
    onSuccess: () => {
      toast.success("Request cancelled. The money is back in your available balance.");
      queryClient.invalidateQueries({ queryKey: ["seller-withdrawals"] });
      queryClient.invalidateQueries({ queryKey: ["seller-wallet"] });
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message ?? "The request was not cancelled.");
    },
  });

  return (
    <div className="mx-auto w-full max-w-5xl px-6 py-8">
      <div className="flex items-start justify-between gap-6">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Withdrawals</h1>
          <p className="mt-1 text-sm text-gray-500">
            Ask for the money you have earned, and follow every request until it lands.
          </p>
        </div>
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm sm:col-span-2">
          <div className="flex items-center gap-2 text-sm text-gray-500">
            <Wallet className="h-4 w-4" />
            Available to withdraw
          </div>
          <div className="mt-2 text-3xl font-semibold tracking-tight text-gray-900">
            {wallet.isLoading ? "—" : egp(availableMinor, currency)}
          </div>
          {owedMinor > 0 ? (
            <p className="mt-2 text-sm leading-relaxed text-amber-700">
              You are {egp(owedMinor, currency)} short: refunds and chargebacks on your orders
              came to more than you have earned. New orders pay that down before anything can be
              withdrawn.
            </p>
          ) : null}
          {owedMinor > 0 ? null : refundReservedMinor > 0 ? (
            <p className="mt-2 text-sm leading-relaxed text-gray-600">
              {heldMinor > 0
                ? `${egp(refundReservedMinor, currency)} of your earnings is going back to buyers in refunds that have not finished processing, and ${egp(heldMinor, currency)} is on hold while we settle a case on one of your orders. Neither is part of the figure above.`
                : `${egp(refundReservedMinor, currency)} of your earnings is going back to buyers in refunds that have not finished processing. It is not part of the figure above.`}
            </p>
          ) : availableClause ? (
            <p className="mt-2 text-sm leading-relaxed text-gray-600">
              {availableClauseOf(availableClause.bucket, egp(availableClause.amountMinor, currency))}
            </p>
          ) : null}
          {wallet.data?.caveat ? (
            <p className="mt-3 flex gap-2 text-xs leading-relaxed text-gray-500">
              <Info className="mt-0.5 h-4 w-4 flex-none text-gray-400" />
              {wallet.data.caveat}
            </p>
          ) : null}
        </div>
        <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
          <div className="flex items-center gap-2 text-sm text-gray-500">
            <Clock3 className="h-4 w-4" />
            Waiting on us
          </div>
          <div className="mt-2 text-3xl font-semibold tracking-tight text-gray-900">
            {wallet.isLoading ? "—" : egp(Number(wallet.data?.pendingRequestMinor ?? 0), currency)}
          </div>
          <p className="mt-3 text-xs text-gray-500">Requests we have not decided yet.</p>
        </div>
      </div>

      <div className="mt-6 rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
        <div className="flex items-center gap-2">
          <Banknote className="h-5 w-5 text-gray-400" />
          <h2 className="text-base font-semibold text-gray-900">Ask for money</h2>
        </div>

        {!open ? (
          <div className="mt-4 flex items-start gap-3 rounded-xl bg-gray-50 p-4 text-sm text-gray-600 ring-1 ring-gray-200">
            <Lock className="mt-0.5 h-4 w-4 flex-none text-gray-400" />
            <p>
              Withdrawals are not open yet. Your balance is being recorded, and the button below
              turns on the day payouts open. Nothing you do now is lost.
            </p>
          </div>
        ) : null}

        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Where to send it</span>
            <select
              className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 shadow-sm focus:border-gray-900 focus:outline-none"
              value={selected}
              onChange={(event) => setDestinationId(event.target.value)}
              disabled={!open || liveDestinations.length === 0}
            >
              {liveDestinations.length === 0 ? (
                <option value="">Add a payout destination first</option>
              ) : null}
              {liveDestinations.map((row) => (
                <option key={row.id} value={row.id}>
                  {(row.type ?? "Destination").replace(/_/g, " ")} · {row.masked ?? row.identifierMasked ?? ""}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="text-sm font-medium text-gray-700">How much</span>
            <div className="mt-1 flex items-center rounded-xl border border-gray-300 bg-white shadow-sm focus-within:border-gray-900">
              <input
                className="w-full rounded-xl px-3 py-2.5 text-sm text-gray-900 focus:outline-none"
                inputMode="decimal"
                placeholder="0.00"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                disabled={!open}
              />
              <span className="px-3 text-sm text-gray-500">{currency}</span>
            </div>
            <span className={`mt-1 block text-xs ${tooMuch ? "text-rose-600" : "text-gray-500"}`}>
              {!open
                ? "Withdrawals are not open yet. This is the balance they will open on, and nothing is lost by waiting."
                : tooMuch
                  ? `More than your available ${egp(availableMinor, currency)}.`
                  : `You can withdraw up to ${egp(availableMinor, currency)} right now.`}
            </span>
          </label>
        </div>

        <div className="mt-5 flex items-center justify-end">
          <button
            type="button"
            className="inline-flex items-center gap-2 rounded-xl bg-gray-900 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-40"
            disabled={!open || !selected || amountMinor <= 0 || tooMuch || ask.isPending}
            onClick={() => ask.mutate()}
          >
            <ArrowUpRight className="h-4 w-4" />
            {ask.isPending ? "Sending…" : "Request withdrawal"}
          </button>
        </div>
      </div>

      <div className="mt-6 rounded-2xl border border-gray-200 bg-white shadow-sm">
        <div className="flex items-center justify-between px-6 py-4">
          <h2 className="text-base font-semibold text-gray-900">Your requests</h2>
          <span className="text-xs text-gray-500">Newest first</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-y border-gray-100 bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
                <th className="px-6 py-3 font-medium">Asked</th>
                <th className="px-6 py-3 font-medium">Amount</th>
                <th className="px-6 py-3 font-medium">To</th>
                <th className="px-6 py-3 font-medium">Status</th>
                <th className="px-6 py-3 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {requests.isLoading ? (
                <tr>
                  <td className="px-6 py-6 text-gray-500" colSpan={5}>
                    Loading your requests…
                  </td>
                </tr>
              ) : null}
              {!requests.isLoading && (requests.data ?? []).length === 0 ? (
                <tr>
                  <td className="px-6 py-10 text-center text-gray-500" colSpan={5}>
                    Nothing yet. The first request you send shows up here.
                  </td>
                </tr>
              ) : null}
              {(requests.data ?? []).map((row) => {
                const chip = STATUS[row.status] ?? {
                  label: row.status,
                  className: "bg-gray-100 text-gray-600 ring-gray-200",
                };
                return (
                  <tr key={row.id} className="border-b border-gray-50 last:border-0">
                    <td className="px-6 py-4 text-gray-600">{when(row.requestedAt)}</td>
                    <td className="px-6 py-4 font-medium text-gray-900">
                      {egp(row.amountMinor, row.currency ?? currency)}
                    </td>
                    <td className="px-6 py-4 text-gray-600">{row.methodMasked ?? "—"}</td>
                    <td className="px-6 py-4">
                      <span
                        className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${chip.className}`}
                        title={row.decisionNote ?? undefined}
                      >
                        {chip.label}
                      </span>
                      {row.status === "declined" && row.decisionNote ? (
                        <p className="mt-1 max-w-xs text-xs text-gray-500">{row.decisionNote}</p>
                      ) : null}
                      {row.status === "failed" ? (
                        <p className="mt-1 max-w-xs text-xs text-gray-500">
                          {row.decisionNote ?? "The bank sent the transfer back."} The money is
                          back in your available balance.
                        </p>
                      ) : null}
                      {row.status === "approved" && row.settlementExpectation ? (
                        <p className="mt-1 text-xs text-gray-500">{row.settlementExpectation}</p>
                      ) : null}
                    </td>
                    <td className="px-6 py-4 text-right">
                      {row.status === "pending" ? (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-gray-600 ring-1 ring-gray-200 transition hover:bg-gray-50 disabled:opacity-40"
                          onClick={() => cancel.mutate(row.id)}
                          disabled={cancel.isPending}
                        >
                          <X className="h-3.5 w-3.5" />
                          Cancel
                        </button>
                      ) : (
                        <span className="text-xs text-gray-400">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export default WithdrawalsPage;

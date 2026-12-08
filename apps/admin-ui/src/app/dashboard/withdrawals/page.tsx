"use client";
import React, { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "react-hot-toast";
import { CheckCircle2, Clock3, Send, XCircle } from "lucide-react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import {
  Button,
  Input,
  Modal,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "packages/ui";

type QueueRow = {
  id: string;
  shopId: string;
  sellerId: string;
  amountMinor: number;
  currency?: string;
  methodType?: string;
  methodMasked?: string;
  status: string;
  requestedAt?: string;
  decidedAt?: string | null;
  decisionNote?: string | null;
  payoutReference?: string | null;
  shopName?: string | null;
  sellerName?: string | null;
  availableMinor?: number | null;
  owedMinor?: number | null;
  settlementExpectation?: string | null;
  settledMinor?: number | null;
  destinationAddedAt?: string | null;
  // Set when an approved payout reached the pay transition and the wallet no longer
  // covered it. The row keeps its approved status, so this is the only thing that says
  // the approval already failed to pay.
  payRefusedAt?: string | null;
  payRefusedAvailableMinor?: number | null;
  payRefusedSettledMinor?: number | null;
};

type Action = "approve" | "decline" | "pay" | "fail";

const egp = (minor: number, currency = "EGP") =>
  `${(Number(minor || 0) / 100).toLocaleString("en-EG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;

/**
 * How old a destination is, said in the unit that matters to the decision.
 *
 * A date alone defeats the point: a destination opened an hour before the request and one
 * opened that morning both read "14 Dec 2026", and the hour is the whole signal. So anything
 * inside a day is counted in minutes or hours, inside a month in days, and older than that as
 * a date. Exported so the thresholds are tested rather than eyeballed.
 */
export const destinationAgeLabel = (
  value?: string | null,
  now: number = Date.now(),
): string => {
  const at = Date.parse(String(value ?? ""));
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.floor((now - at) / 60000));
  if (minutes < 60) return `added ${minutes === 1 ? "1 minute" : `${minutes} minutes`} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `added ${hours === 1 ? "1 hour" : `${hours} hours`} ago`;
  const days = Math.floor(hours / 24);
  if (days < 31) return `added ${days === 1 ? "1 day" : `${days} days`} ago`;
  return `added ${new Date(at).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  })}`;
};

const when = (value?: string | null) =>
  value
    ? new Date(value).toLocaleString("en-GB", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";

const PROMISES = [
  "Arrives immediately",
  "Arrives within a few hours",
  "Arrives within 3 working days",
  "Settles next business day when submitted before 2:00 PM",
];

const ACTIONS: Record<
  Action,
  { title: string; hint: string; needs: "promise" | "note" | "payment" }
> = {
  approve: {
    title: "Approve this request",
    hint: "The seller is told when the money will be final. That promise is stored on the request, so it cannot change later.",
    needs: "promise",
  },
  decline: {
    title: "Decline this request",
    hint: "The seller reads this reason. Write what they need to fix.",
    needs: "note",
  },
  pay: {
    title: "Record the payout",
    hint: "Enter what the rail actually paid, not what was asked for, and its own transaction id.",
    needs: "payment",
  },
  fail: {
    title: "Record that the payout did not arrive",
    hint: "The seller was told this was approved, so the rail's reason goes on the request and the money returns to their available balance.",
    needs: "note",
  },
};

const WithdrawalsQueuePage = () => {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState<{ row: QueueRow; action: Action } | null>(null);
  const [note, setNote] = useState("");
  const [promise, setPromise] = useState(PROMISES[0]);
  const [sellerBearsFees, setSellerBearsFees] = useState(false);
  const [settled, setSettled] = useState("");
  const [reference, setReference] = useState("");

  const queue = useQuery({
    queryKey: ["admin-withdrawal-queue"],
    queryFn: async () => {
      const res = await axiosInstance.get("/order/api/admin/seller-withdrawals");
      return {
        rows: (res.data?.withdrawals ?? []) as QueueRow[],
        asOf: (res.data?.figuresAsOf ?? null) as string | null,
        hasMore: res.data?.hasMore === true,
      };
    },
  });

  const decide = useMutation({
    mutationFn: async (input: { id: string; action: Action }) => {
      const body: Record<string, unknown> = { action: input.action };
      if (input.action === "approve") {
        body.settlementExpectation = promise;
        // Sent unflipped, and the direction is the column's: `customerBearsFees: true` means the
        // fee came out of what the seller received (prisma/schema.prisma:1354-1358), which is
        // what a checked "The seller bears the rail's fees" says. The field's name reads the
        // other way round because "customer" there is the payout's recipient, not a buyer.
        body.customerBearsFees = sellerBearsFees;
      }
      if (input.action === "decline" || input.action === "fail") body.note = note;
      if (input.action === "pay") {
        body.settledMinor = Math.round(Number(settled.replace(/[^\d.]/g, "")) * 100) || 0;
        body.payoutReference = reference;
      }
      const res = await axiosInstance.post(
        `/order/api/admin/seller-withdrawals/${input.id}/decide`,
        body,
      );
      return res.data;
    },
    onSuccess: () => {
      toast.success("Recorded.");
      setOpen(null);
      setNote("");
      setSettled("");
      setReference("");
      queryClient.invalidateQueries({ queryKey: ["admin-withdrawal-queue"] });
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message ?? "Nothing was changed.");
    },
  });

  const start = (row: QueueRow, action: Action) => {
    setNote("");
    // Deliberately empty: the figure has to come off the rail's confirmation, and a field
    // that arrives prefilled invites recording the request as if it were the payment.
    setSettled("");
    setReference("");
    setPromise(PROMISES[0]);
    setSellerBearsFees(false);
    setOpen({ row, action });
  };

  const rows = queue.data?.rows ?? [];
  // When the figures beside each row were read. They are computed at page load and nothing
  // re-reads them, so the screen says when - a stale figure that looks current is worse than
  // one that is marked as old.
  const figuresAsOf = queue.data?.asOf ?? null;
  // A bare time reads as today's on a tab left open overnight, which is the wrong impression
  // on a money screen, so the date appears whenever the read was not today.
  const figuresAsOfLabel = figuresAsOf
    ? (() => {
        const at = new Date(figuresAsOf);
        const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
        const sameDay = at.toDateString() === new Date().toDateString();
        return sameDay
          ? time
          : `${at.toLocaleDateString("en-GB", { day: "2-digit", month: "short" })} ${time}`;
      })()
    : null;
  const pending = rows.filter((row) => row.status === "pending");
  // A refused payout keeps its approved status but cannot be sent until the wallet covers
  // it, so counting it here would tell an admin that N payouts are waiting to go out when
  // some of them are waiting on money that is not there.
  const approved = rows.filter((row) => row.status === "approved" && !row.payRefusedAt);
  const refused = rows.filter((row) => row.status === "approved" && row.payRefusedAt);

  return (
    <div className="mx-auto w-full max-w-6xl px-6 py-8">
      <div className="flex items-start justify-between gap-6">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Seller withdrawals</h1>
          <p className="mt-1 text-sm text-gray-500">
            The oldest requests waiting on a decision, up to a hundred at a time. Approve one,
            decline it with a reason, or record what the rail paid.
          </p>
        </div>
        <div className="flex gap-3">
          <div className="rounded-xl border border-gray-200 bg-white px-4 py-2 text-center shadow-sm">
            <div className="text-xs text-gray-500">Waiting</div>
            <div className="text-lg font-semibold text-gray-900">{queue.isError ? "\u2014" : pending.length}</div>
          </div>
          <div className="rounded-xl border border-gray-200 bg-white px-4 py-2 text-center shadow-sm">
            <div className="text-xs text-gray-500">Approved, not paid</div>
            <div className="text-lg font-semibold text-gray-900">{queue.isError ? "\u2014" : approved.length}</div>
          </div>
          {/* Its own figure rather than a sub-line under the one beside it: a sub-line
              buried the count between two wrapped labels and made the reader learn that it
              was excluded from the number above. A card says it without an explanation. */}
          <div className="rounded-xl border border-gray-200 bg-white px-4 py-2 text-center shadow-sm">
            <div className="text-xs text-gray-500">Refused</div>
            <div className="text-lg font-semibold text-gray-900">{queue.isError ? "\u2014" : refused.length}</div>
          </div>
        </div>
      </div>

      {/* Above the table, not in it: inside the table's horizontal scroll the sentence is
          clipped at the right edge on a phone, and an error nobody can read without swiping
          sideways is the same as no error at all. */}
      {queue.isError ? (
        <div
          className="mt-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          role="alert"
        >
          Could not load the queue.{" "}
          <button type="button" className="underline" onClick={() => queue.refetch()}>
            Try again
          </button>
        </div>
      ) : null}

      <div className="mt-6 rounded-2xl border border-gray-200 bg-white shadow-sm">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Asked</TableHead>
              <TableHead className="w-[128px] whitespace-nowrap text-right">Amount</TableHead>
              {/* The read time sits under the column name rather than beside it: beside it, it
                  widened this column and took the room from Amount, which then broke
                  "250.00 EGP" across two lines on the figure an admin pays against. */}
              <TableHead className="w-[168px]">
                <div>After this request</div>
                {figuresAsOfLabel ? (
                  <div className="text-xs font-normal whitespace-nowrap text-gray-400">
                    as of {figuresAsOfLabel}
                  </div>
                ) : null}
              </TableHead>
              <TableHead>Destination</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Decision</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {queue.isLoading ? (
              <TableRow>
                <TableCell colSpan={6} className="py-6 text-gray-500">
                  Loading the queue…
                </TableCell>
              </TableRow>
            ) : null}
            {/* A failed read used to take the empty path: `queue.data?.rows ?? []` made the
                queue an empty array, the three cards read zero and this sentence told the
                admin nothing was waiting while a seller's request sat in it. The read has
                its own limiter (30 a minute per admin, answering 429), so a refusal is
                reachable with nothing else going wrong. The failure is stated above the
                table, and this sentence only renders once a read has succeeded. */}
            {!queue.isLoading && !queue.isError && rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-gray-500">
                  Nothing is waiting. Requests appear here the moment a seller asks.
                </TableCell>
              </TableRow>
            ) : null}
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="text-gray-600">
                  <div className="flex items-center gap-2">
                    <Clock3 className="h-3.5 w-3.5 text-gray-400" />
                    {when(row.requestedAt)}
                  </div>
                  {/* Whose money this is. The queue used to print the last six characters of
                      the shop id, which told an admin nothing they could act on. The id
                      fragment stays as the fallback for a shop or seller that is gone. */}
                  <div className="mt-0.5 text-xs text-gray-600">
                    {row.shopName ?? `shop ${row.shopId.slice(-6)}`}
                  </div>
                  {row.sellerName ? (
                    <div className="text-xs text-gray-400">{row.sellerName}</div>
                  ) : null}
                </TableCell>
                <TableCell className="whitespace-nowrap text-right font-medium tabular-nums text-gray-900">
                  {egp(row.amountMinor, row.currency)}
                </TableCell>
                <TableCell className="text-gray-600">
                  {/* What the shop can be paid right now, from the same derivation the
                      seller's own screen uses. A dash means the figure could not be read,
                      which is not the same as zero. Whether the button refuses, warns or pays
                      anyway is a decision that is not made on this screen. */}
                  {typeof row.availableMinor === "number" ? (
                    // A wallet under zero means availableMinor is 0, so printing the figure and
                    // then the shortfall under it says one fact twice, and the "0.00 EGP" above
                    // the reason invites reading it as "nothing to pay with". The reason
                    // replaces the figure instead, so each row carries one number about the
                    // shop and, when it applies, the sentence that explains it.
                    typeof row.owedMinor === "number" && row.owedMinor > 0 ? (
                      <div className="text-amber-700">
                        wallet is {egp(row.owedMinor, row.currency)} under zero
                      </div>
                    ) : (
                      <>
                        <div className="whitespace-nowrap">
                          {egp(row.availableMinor, row.currency)}
                        </div>
                        {row.availableMinor === 0 ? (
                          <div className="mt-0.5 text-xs text-gray-500">
                            nothing left after this request
                          </div>
                        ) : null}
                      </>
                    )
                  ) : (
                    <span className="text-gray-400">—</span>
                  )}
                </TableCell>
                <TableCell className="text-gray-600">
                  <div className="capitalize">{(row.methodType ?? "—").replace(/_/g, " ")}</div>
                  <div className="text-xs text-gray-400">{row.methodMasked ?? ""}</div>
                  {/* How old the destination is. A wallet or account opened minutes before a
                      request is what a takeover looks like, and this is the last screen where
                      a person can see it before the money leaves. */}
                  {row.destinationAddedAt ? (
                    <div className="mt-0.5 text-xs text-gray-400">
                      {destinationAgeLabel(row.destinationAddedAt)}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell>
                  <span
                    className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${
                      row.status === "approved"
                        ? row.payRefusedAt
                          ? "bg-amber-50 text-amber-700 ring-amber-200"
                          : "bg-blue-50 text-blue-700 ring-blue-200"
                        : "bg-amber-50 text-amber-700 ring-amber-200"
                    }`}
                  >
                    {row.payRefusedAt
                      ? "Did not pay"
                      : row.status === "approved"
                        ? "Approved"
                        : "Waiting"}
                  </span>
                  {row.payRefusedAt ? (
                    <div className="mt-1 text-xs text-amber-700">
                      The wallet held{" "}
                      {egp(row.payRefusedAvailableMinor ?? 0, row.currency)} of the{" "}
                      {egp(
                        row.payRefusedSettledMinor ?? row.settledMinor ?? row.amountMinor,
                        row.currency,
                      )}{" "}
                      it tried to pay.
                    </div>
                  ) : null}
                  {row.payoutReference ? (
                    <div className="mt-1 text-xs text-gray-400">{row.payoutReference}</div>
                  ) : null}
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {row.status === "pending" ? (
                      <>
                        <Button size="sm" onClick={() => start(row, "approve")}>
                          <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                          Approve
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => start(row, "decline")}>
                          <XCircle className="mr-1 h-3.5 w-3.5" />
                          Decline
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button size="sm" onClick={() => start(row, "pay")}>
                          <Send className="mr-1 h-3.5 w-3.5" />
                          Mark paid
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => start(row, "fail")}>
                          Payout failed
                        </Button>
                      </>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <p className="mt-3 px-4 text-xs text-gray-500">
          Each figure already has the shop&apos;s waiting requests taken off it, including the
          one on its own row.
        </p>
        {queue.data?.hasMore ? (
          <p className="mt-3 px-4 text-xs text-gray-500">
            Showing the 100 oldest waiting requests. The rest appear here as these are decided.
          </p>
        ) : null}
      </div>

      <Modal
        isOpen={open !== null}
        onClose={() => setOpen(null)}
        title={open ? ACTIONS[open.action].title : ""}
      >
        {open ? (
          <div className="space-y-4">
            <p className="text-sm text-gray-500">{ACTIONS[open.action].hint}</p>
            <div className="rounded-xl bg-gray-50 px-4 py-3 text-sm text-gray-700">
              {egp(open.row.amountMinor, open.row.currency)} to {open.row.methodMasked ?? "the destination"}
            </div>
            {open.row.settlementExpectation ? (
              <p className="text-xs text-gray-600">
                Promised to the seller at approval: {open.row.settlementExpectation}
              </p>
            ) : null}

            {ACTIONS[open.action].needs === "promise" ? (
              <>
                <label className="block text-sm">
                  <span className="font-medium text-gray-700">When the money will be final</span>
                  <select
                    className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm"
                    value={promise}
                    onChange={(event) => setPromise(event.target.value)}
                  >
                    {PROMISES.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-start gap-2 text-sm text-gray-700">
                  <input
                    className="mt-1"
                    type="checkbox"
                    checked={sellerBearsFees}
                    onChange={(event) => setSellerBearsFees(event.target.checked)}
                  />
                  <span>
                    The seller bears the rail&apos;s fees
                    <span className="mt-0.5 block text-xs text-gray-500">
                      Left unchecked, the platform absorbs the fee and the seller receives the
                      full amount.
                    </span>
                  </span>
                </label>
              </>
            ) : null}

            {ACTIONS[open.action].needs === "note" ? (
              <label className="block text-sm">
                <span className="font-medium text-gray-700">
                  {open.action === "fail" ? "The rail's reason" : "Why, in the seller's words"}
                </span>
                <textarea
                  className="mt-1 w-full rounded-xl border border-gray-300 px-3 py-2.5 text-sm"
                  rows={3}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                />
              </label>
            ) : null}

            {ACTIONS[open.action].needs === "payment" ? (
              <>
                <label className="block text-sm">
                  <span className="font-medium text-gray-700">What the rail actually paid</span>
                  <Input
                    className="mt-1"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={settled}
                    onChange={(event) => setSettled(event.target.value)}
                  />
                  <span className="mt-1 block text-xs text-gray-500">
                    From the rail&apos;s confirmation, not from the request. The request asked for{" "}
                    {egp(open.row.amountMinor, open.row.currency)}.
                  </span>
                </label>
                <label className="block text-sm">
                  <span className="font-medium text-gray-700">The rail&apos;s transaction id</span>
                  <Input
                    className="mt-1"
                    value={reference}
                    onChange={(event) => setReference(event.target.value)}
                  />
                </label>
              </>
            ) : null}

            <div className="flex justify-end gap-3 pt-2">
              <Button variant="outline" onClick={() => setOpen(null)}>
                Cancel
              </Button>
              <Button
                disabled={
                  decide.isPending ||
                  (ACTIONS[open.action].needs === "note" && note.trim().length === 0) ||
                  (ACTIONS[open.action].needs === "payment" &&
                    (reference.trim().length === 0 || Number(settled) <= 0))
                }
                onClick={() => decide.mutate({ id: open.row.id, action: open.action })}
              >
                {decide.isPending ? "Recording…" : "Record"}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
};

export default WithdrawalsQueuePage;

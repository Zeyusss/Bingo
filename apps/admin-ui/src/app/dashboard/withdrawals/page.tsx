"use client";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { readStateIsStale, readStateOf } from "@packages/utils/query-read-state";
import { toast } from "react-hot-toast";
import { CheckCircle2, ChevronRight, Clock3, Send, XCircle } from "lucide-react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { useAdminStepUp, withStepUp } from "../../../utils/adminStepUp";
import ShopsWithoutALiveDestination from "./ShopsWithoutALiveDestination";
import { WithdrawalsOpenCard } from "../../shared/components/WithdrawalsOpenCard";
import { CONFIRM_UNKNOWN_MESSAGE } from "../../../utils/write-outcome";
import { formatEgp } from "@packages/utils/currency";
import {
  settlementChoiceHelper,
  settlementChoicePrompt,
  settlementChoicesFor,
  settlementExpectationLabel,
} from "@packages/utils/seller-withdrawal";
import {
  RETIRED_DESTINATION_TYPES,
  isRetiredDestination,
} from "@packages/utils/seller-payout-retired";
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
  // Who decided it and who paid it, by id and by name. The queue read the ids and printed neither,
  // so "Approved" was a word with no name behind it on the screen that releases money; the name is
  // the proof a money decision is one a person can be asked about.
  decidedBy?: string | null;
  decidedByName?: string | null;
  paidBy?: string | null;
  paidByName?: string | null;
  decisionNote?: string | null;
  payoutReference?: string | null;
  shopName?: string | null;
  sellerName?: string | null;
  // The name on the account the money is going to, and whether anybody has checked it. Both
  // come off the destination row the queue reads; the identifier itself never leaves the
  // service.
  holderName?: string | null;
  destinationVerifiedStatus?: string | null;
  availableMinor?: number | null;
  owedMinor?: number | null;
  settlementExpectation?: string | null;
  settledMinor?: number | null;
  // When the money left. The queue did not select it, so nothing on any screen could say when
  // a payout happened - only that one had.
  settledAt?: string | null;
  destinationAddedAt?: string | null;
  // Set when an approved payout reached the pay transition and the wallet no longer
  // covered it. The row keeps its approved status, so this is the only thing that says
  // the approval already failed to pay.
  payRefusedAt?: string | null;
  payRefusedAvailableMinor?: number | null;
  payRefusedSettledMinor?: number | null;
};

type Action = "approve" | "decline" | "pay" | "fail";

/**
 * The name of a destination type for a person to read.
 *
 * `stripe_connect` is the database's name for the rail, not its name on a screen: the
 * destination cell has always rendered it as "Stripe Connect" through CSS, and the banner
 * and the tooltip printed the stored value raw. A raw enum on the screen that releases money
 * is the same defect as a sentence that describes the code instead of the world.
 */
const destinationLabel = (type: string): string =>
  type
    .split("_")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");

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

/**
 * What a paid row says instead of a status pill.
 *
 * A settled request answers the three questions an admin matching a bank line has: how much
 * left, when, and under which reference. The figure goes through the shared money formatter,
 * the same one every other amount on the site prints with, so a payout cannot read in a
 * spelling of its own. A row that has not been paid has no such line, and this returns null
 * for it rather than an empty string.
 */
export const settledParts = (
  row: QueueRow,
): { figure: string; on: string | null; ref: string | null; note: string | null; settledShort: boolean } | null => {
  if (row.status !== "paid") return null;
  return {
    figure: typeof row.settledMinor === "number" ? formatEgp(row.settledMinor / 100) : "\u2014",
    // Whether the rail sent less than the seller asked for. The figure is already on the row
    // either way; this is what lets it point instead of merely not lying. Computed here, beside
    // the figure it qualifies, so the screen cannot highlight one reading of a row and print
    // another. A row whose settled figure was never recorded is not short: absent is not a
    // shortfall, and painting a dash amber would report one nothing measured. The comparison is
    // strict rather than a difference, and it is written down here as a defence: the pay arm of
    // `seller-withdrawal-decision.ts` refuses a missing figure (:252-261, 400) and a figure above
    // the request (:262-268, 409), and `withdrawal-decide.ts:77` feeds the request's own
    // amountMinor into that decision, so for every row it can write `!==` and `<` agree. What the
    // strict form buys is that the rule is stated where a later edit can see it, and that a page
    // subtracting in one direction cannot print a negative the first time a row arrives from
    // outside that path - a manual correction, a future writer, a restored backup.
    settledShort:
      typeof row.settledMinor === "number" && row.settledMinor < row.amountMinor,
    // The date is its own clause and it is dropped when there is none: a row paid before the
    // settled time was recorded still says how much and under which reference, and printing
    // "on" with nothing after it reads as a missing value where there is simply no date.
    on: row.settledAt ? `on ${when(row.settledAt)}` : null,
    ref: row.payoutReference ?? null,
    // What the admin said about how it was settled. On a rail that still pays this is empty and
    // the line is the reference alone; on a rail retired under an approved request it is the
    // only thing on the row that says a person moved the money, because the reference in that
    // case is a hand transfer's, typed into the rail's field.
    note: (row.decisionNote ?? "").trim() || null,
  };
};

/**
 * Who decided this request, and when.
 *
 * The row carried `decidedBy` and `decidedAt` and the screen printed neither. "Approved" with no
 * name and no date is a state with nobody behind it, on the one screen that sends money - and the
 * approval is exactly the decision a seller is told about. A row whose admin account is gone keeps
 * its date and says the name could not be read, rather than dropping the clause or printing an id.
 *
 * The seller's copy of the same request says when it was approved and never who: it is his record of
 * where his money is, not a record of who did what.
 */
export const decisionLine = (row: QueueRow): string | null => {
  if (row.status !== "approved" && row.status !== "declined" && row.status !== "failed") return null;
  // `failed` is a request that WAS approved and whose rail then sent the money back. The block above
  // this line already says the transfer came back, so this line says who approved it and when, and it
  // must never say "declined": that would attribute a refusal to the admin who approved the request,
  // on the screen an admin reads to decide whether the money is right.
  const verb = row.status === "declined" ? "declined" : "approved";
  const who = row.decidedByName ?? (row.decidedBy ? "by an account that no longer exists" : null);
  const when_ = row.decidedAt ? `on ${when(row.decidedAt)}` : null;
  const parts = [verb, who, when_].filter(Boolean);
  return parts.length > 1 ? parts.join(" ") : null;
};

export const settledLine = (row: QueueRow): string | null => {
  const parts = settledParts(row);
  if (!parts) return null;
  // Figure, day and reference only. The sentence an admin wrote about a hand settlement is
  // printed as its own line under this one: appended here it would be stated twice, and the
  // line is the part a reader matches against a bank statement.
  return `settled ${parts.figure}${parts.on ? ` ${parts.on}` : ""}${parts.ref ? ` \u00b7 ref ${parts.ref}` : ""}`;
};

/**
 * What this queue calls each status.
 *
 * The words are the seller's own screen's (`apps/seller-ui/.../withdrawals/page.tsx`, `STATUS`),
 * because one request has to read the same on both: an admin who sees "Declined" here and
 * "Waiting" there has to work out which screen is lying about it.
 *
 * This table replaced a last arm that answered "Waiting" - the word for "nobody has decided
 * yet" - for every status it did not name, so a declined request and a payout the rail had
 * already refused both wore it. A table with no default cannot fall through that way: a status
 * missing from it renders as the raw status word, which is ugly and true rather than a sentence
 * that is wrong.
 *
 * Exported for the specs, like the seller's table: a case that pins what a pill says should name
 * this table rather than retype its classes, or the two drift apart the next time one changes.
 */
export const QUEUE_STATUS: Record<string, { label: string; className: string }> = {
  pending: { label: "Waiting", className: "bg-amber-50 text-amber-700 ring-amber-200" },
  approved: { label: "Approved", className: "bg-blue-50 text-blue-700 ring-blue-200" },
  paid: { label: "Paid", className: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  declined: { label: "Declined", className: "bg-rose-50 text-rose-700 ring-rose-200" },
  cancelled: { label: "Cancelled", className: "bg-gray-100 text-gray-600 ring-gray-200" },
  failed: { label: "Payout failed", className: "bg-orange-50 text-orange-700 ring-orange-200" },
};

const statusPill = (row: QueueRow): { label: string; className: string } =>
  QUEUE_STATUS[String(row.status ?? "")] ?? {
    label: String(row.status ?? "Unknown"),
    className: "bg-gray-100 text-gray-600 ring-gray-200",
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

// What an approval may say about when the money is final. The list is built per request from
// packages/utils/seller-withdrawal.ts, beside the channel table it is read from, so a rail's own
// duration is neither typed a second time here nor offered for a channel this destination does
// not use. Nothing in it is preselected: the strongest claim in the list must not be the one an
// admin already has chosen before they have read it.

const ACTIONS: Record<
  Action,
  { title: string; hint: string; needs: "promise" | "note" | "payment" }
> = {
  approve: {
    title: "Approve this request",
    hint: "The seller reads what you choose here, and it is stored on the request so it cannot change later.",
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
    // The reason, and nothing about the balance. A failed request only stops holding back the
    // balance - nothing is credited - so whether available came back whole depends on what moved
    // first or since. An admin who reads that it did will tell the seller so, which is how the
    // claim outlives the sentence on the page. The note is required by the form below and by
    // decideWithdrawal, so the hint does not have to carry that rule as well.
    title: "Record that the payout did not arrive",
    hint: "The seller was told this was approved, so the rail's reason goes on the request.",
    needs: "note",
  },
};

const WithdrawalsQueuePage = () => {
  const stepUp = useAdminStepUp();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState<{ row: QueueRow; action: Action } | null>(null);
  // The server's refusal, kept where the admin can read it. A toast is gone in seconds while the
  // modal stays open and Record stays enabled, so the reason it refused belongs beside the
  // control that caused it - otherwise the only move left is to press the same button again.
  const [decideError, setDecideError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  // No preselection: an empty answer is refused by the server, and an admin who has to pick is
  // an admin who has thought about whether this transfer has a time at all.
  const [promise, setPromise] = useState("");
  // Set once the account check has been recorded from this modal, so the decision can be made
  // without closing it. The row's own state covers the case where it was already checked.
  const [checked, setChecked] = useState(false);
  const [sellerBearsFees, setSellerBearsFees] = useState(false);
  const [settled, setSettled] = useState("");
  const [reference, setReference] = useState("");

  // Which queue the table is showing. Deciding is what this screen is for, so the waiting
  // queue is the default; the paid rows are where a request goes when it leaves that queue.
  const [scope, setScope] = useState<"waiting" | "paid">("waiting");
  // A request on a rail we no longer pay on cannot be settled, and nothing else on this
  // screen says so. The filter is a server read, not a filter over the hundred rows this
  // page holds: the rows it exists for are the ones nobody scrolls to.
  const [retiredOnly, setRetiredOnly] = useState(false);

  const queue = useQuery({
    queryKey: ["admin-withdrawal-queue", retiredOnly],
    queryFn: async () => {
      const res = await axiosInstance.get(
        `/order/api/admin/seller-withdrawals${retiredOnly ? "?rail=retired" : ""}`,
      );
      return {
        rows: (res.data?.withdrawals ?? []) as QueueRow[],
        asOf: (res.data?.figuresAsOf ?? null) as string | null,
        hasMore: res.data?.hasMore === true,
        // Counted over the whole waiting queue by the route, so this number can say "there
        // are three" when none of the three is in the page the screen was given.
        retiredRailCount: Math.max(0, Math.round(Number(res.data?.retiredRail?.count ?? 0))),
        // Only `false` closes the door. A response without the field - an older service, or a
        // failed read - leaves this true, so the console never claims intake is shut on the
        // strength of a field it did not receive.
        withdrawalsOpen: res.data?.withdrawalsOpen !== false,
      };
    },
  });

  const paidQueue = useQuery({
    queryKey: ["admin-withdrawal-paid-queue"],
    queryFn: async () => {
      const res = await axiosInstance.get("/order/api/admin/seller-withdrawals?status=paid");
      return {
        rows: (res.data?.withdrawals ?? []) as QueueRow[],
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
        // The admin's own sentence about how the money moved, and only on a destination whose
        // rail was retired under an approved request. On those rows it is required and it is
        // the only thing on the record that says a person moved the money - the reference
        // beside it is a hand transfer's. It is not sent for a rail that can still pay: the
        // note is printed as the seller's own status tooltip, so a remark an admin writes on an
        // ordinary pay would be readable by the seller, which is not what this field is for.
        // `open` is the dialog's state and the type lets it be null; a pay can only be sent from
        // that dialog, and if it were closed mid-submit the note is simply not sent - the route
        // refuses a retired-destination pay without one, so that surfaces instead of passing
        // quietly.
        if (isRetiredDestination(open?.row.methodType) && note.trim()) body.note = note.trim();
      }
      // The decision releases money, so the server wants a code entered in the last fifteen
      // minutes. withStepUp asks for one on the first refusal and then sends this exact body
      // again - once.
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(`/order/api/admin/seller-withdrawals/${input.id}/decide`, body),
      );
      return res.data;
    },
    onSuccess: () => {
      setDecideError(null);
      toast.success("Recorded.");
      setOpen(null);
      setNote("");
      setSettled("");
      setReference("");
      queryClient.invalidateQueries({ queryKey: ["admin-withdrawal-queue"] });
      // The paid list is its own key, and it is not a child of the waiting one: the two differ
      // in their first element, so invalidating ["admin-withdrawal-queue"] can never reach
      // ["admin-withdrawal-paid-queue"] whatever react-query's matching does. Left alone, the
      // paid rows stayed as they were at page load, so an admin who recorded a payout and then
      // pressed Paid read a list that still held the row just paid, and a count to match.
      // Display only - no money moves from a stale list - but the paid screen is the one this
      // exists for, so it is refreshed here.
      queryClient.invalidateQueries({ queryKey: ["admin-withdrawal-paid-queue"] });
    },
    onError: (error: any) => {
      // No response at all means no evidence: this route can answer after it committed, because the
      // decision is written before the response is built from the row it returns. The server's own
      // words when it sent any, and the unknown state when it sent none - not a claim that nothing
      // was changed, which is the one thing this client cannot know here.
      const message = error?.response?.data?.message ?? CONFIRM_UNKNOWN_MESSAGE;
      setDecideError(message);
      toast.error(message);
    },
  });

  // Recording that the account was checked. The server refuses it when the seller's identity
  // has not been reviewed, because there is then nothing to compare the name against, and it
  // refuses a decision on an unchecked account whatever this screen does.
  const check = useMutation({
    mutationFn: async (id: string) => {
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(
          `/order/api/admin/seller-withdrawals/${id}/verify-account`,
        )
      );
      return res.data;
    },
    onSuccess: () => {
      toast.success("Account check recorded.");
      setChecked(true);
      queryClient.invalidateQueries({ queryKey: ["admin-withdrawal-queue"] });
      // The check is a fact a paid row prints too, so the paid list is refreshed with it.
      queryClient.invalidateQueries({ queryKey: ["admin-withdrawal-paid-queue"] });
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message ?? "Nothing was recorded.");
    },
  });

  const start = (row: QueueRow, action: Action) => {
    setDecideError(null);
    setNote("");
    // Deliberately empty: the figure has to come off the rail's confirmation, and a field
    // that arrives prefilled invites recording the request as if it were the payment.
    setSettled("");
    setReference("");
    setPromise("");
    setChecked(false);
    setSellerBearsFees(false);
    setOpen({ row, action });
  };

  const rows = queue.data?.rows ?? [];
  // When the figures beside each row were read. They are computed at page load and nothing
  // re-reads them, so the screen says when - a stale figure that looks current is worse than
  // one that is marked as old.
  const figuresAsOf = queue.data?.asOf ?? null;
  const retiredRailCount = queue.data?.retiredRailCount ?? 0;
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
  // The paid queue is a second read, not a filter over the first: a settled row is not in the
  // waiting rows at all, which is why it could not be shown here before the route learned a
  // scope. Its own read also means the counts above stay counts of what is waiting.
  const paidRows = paidQueue.data?.rows ?? [];
  const showingPaid = scope === "paid";

  // One sentence, three claims, all of them checkable against this tree: the rail is retired,
  // no payout here is sent automatically for ANY destination, and this row cannot go through
  // its rail at all. The middle claim is the one that used to be missing - the old copy gave
  // the retired rail as the reason for something true of every rail, so an admin could read it
  // backwards, that a live rail pays itself and only this one needs them.
  //
  // The first sentence is state-neutral on purpose. The count is `status in [pending,
  // approved]` on a retired rail, so the rows it counts include one that has not been decided
  // yet: "was approved for" would tell an admin an approval nobody gave.
  //
  // The instruction names no control, and that is deliberate. The controls differ by state -
  // Approve and Decline on a pending row, Mark paid and Payout failed on an approved one, and
  // `decline` accepts only pending, so an approved row has no Decline at all - while this is
  // ONE render over a count that mixes both states. "The actions on the row" is true of every
  // row the count covers and does not promise a control that row does not have. Earlier drafts
  // said "or decline it", which named a control absent from the row this banner exists for.
  //
  // The manual-payment instruction is scoped to an approved request, because payment is not
  // available on a row that is still waiting: the copy used to tell an admin to settle every
  // row it counted and record the reference, including the pending one where neither is
  // possible yet. What the banner can say of every row it counts is that nothing here pays
  // itself and that the row's own actions are where it moves; what an admin does outside Bingo
  // is said only of the row that is approved.
  const retiredRailLabels = RETIRED_DESTINATION_TYPES.map(destinationLabel).join(" or ");
  const retiredRailIs = "which we no longer pay";
  const retiredRailSentence =
    retiredRailCount === 0
      ? "No request is waiting on a retired rail now."
      : retiredRailCount === 1
        ? `This request is on ${retiredRailLabels}, ${retiredRailIs}. It cannot go through its rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here.`
        : `These ${retiredRailCount} requests are on ${retiredRailLabels}, ${retiredRailIs}. None of them can go through their rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here.`;
  const tableRows = showingPaid ? paidRows : rows;
  // What each read has actually answered, asked once instead of inferred from `isLoading`.
  // `!isLoading` is true for a paused read, so the two arms below used to treat a paused queue
  // as an empty one - "Nothing is waiting" over a list nobody had read - and the cards printed
  // four zeros for money that had not been counted.
  const emptyRows = (payload: any) => Array.isArray(payload?.rows) && payload.rows.length === 0;
  const queueState = readStateOf(
    { isPending: queue.isPending, isLoading: queue.isLoading, isError: queue.isError, fetchStatus: queue.fetchStatus, data: queue.data },
    emptyRows,
  );
  const paidState = readStateOf(
    { isPending: paidQueue.isPending, isLoading: paidQueue.isLoading, isError: paidQueue.isError, fetchStatus: paidQueue.fetchStatus, data: paidQueue.data },
    emptyRows,
  );
  const tableState = showingPaid ? paidState : queueState;
  // The staleness half of the same predicate, which neither read on this page asked. The label under
  // the column is the server's own read time carried in the payload, so it does not move when a
  // refetch pauses: with data on screen and the refetch paused, the figures read as current.
  const tableIsStale = readStateIsStale(
    showingPaid
      ? { data: paidQueue.data, fetchStatus: paidQueue.fetchStatus }
      : { data: queue.data, fetchStatus: queue.fetchStatus },
  );
  const tableBusy = tableState === "reading";
  const tableFailed = tableState === "failed";
  const tablePaused = tableState === "paused";
  // A figure is only printed when a read answered it. A paused read is not a zero, and the dash
  // is what this page already uses for a figure it does not have.
  const figureOf = (state: string, count: number): string | number =>
    state === "failed" || state === "paused" ? "\u2014" : count;
  const tableHasMore = showingPaid
    ? paidQueue.data?.hasMore === true
    : queue.data?.hasMore === true;
  // Whether the account in the open modal has been checked: either the row already says so, or
  // the admin recorded it from this modal a moment ago and the list has not re-rendered under
  // them yet. The decision is refused on the server either way; this only stops the button
  // being pressed into a refusal.
  const accountChecked = open
    ? checked || open.row.destinationVerifiedStatus === "verified"
    : false;

  return (
    <div className="mx-auto w-full max-w-6xl px-6 py-8">
      <div className="flex items-start justify-between gap-6">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Seller withdrawals</h1>
          <p className="mt-1 text-sm text-gray-500">
            {showingPaid
              ? "What has already been paid, newest first, up to a hundred at a time. Each row says what was sent, when, and under which reference."
              : "The oldest requests waiting on a decision, up to a hundred at a time. Approve one, decline it with a reason, or record what the rail paid."}
          </p>
          {/* The question this queue is worked to answer is "why is nothing coming through", and
              a closed intake and a quiet one looked identical: both an empty list. The sellers'
              own screen says in four places that withdrawals are not open yet; this one said
              nothing, so an operator watching "Waiting" sit at the same number had no way to
              learn why. Only when the response says so, and only about intake - the requests
              already in the queue can still be decided and paid, which is what makes working a
              closed queue worth doing. */}
          {queue.data?.withdrawalsOpen === false ? (
            <p className="mt-2 max-w-2xl rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Intake is closed, so no new request can arrive: this queue only shrinks until withdrawals are opened. Requests already here can still be decided and paid.
            </p>
          ) : null}
        </div>
        <div className="flex gap-3">
          <div className="rounded-xl border border-gray-200 bg-white px-4 py-2 text-center shadow-sm">
            <div className="text-xs text-gray-500">Waiting</div>
            <div className="text-lg font-semibold text-gray-900">{figureOf(queueState, pending.length)}</div>
          </div>
          <div className="rounded-xl border border-gray-200 bg-white px-4 py-2 text-center shadow-sm">
            <div className="text-xs text-gray-500">Approved, not paid</div>
            <div className="text-lg font-semibold text-gray-900">{figureOf(queueState, approved.length)}</div>
          </div>
          {/* Its own figure rather than a sub-line under the one beside it: a sub-line
              buried the count between two wrapped labels and made the reader learn that it
              was excluded from the number above. A card says it without an explanation. */}
          <div className="rounded-xl border border-gray-200 bg-white px-4 py-2 text-center shadow-sm">
            <div className="text-xs text-gray-500">Refused</div>
            <div className="text-lg font-semibold text-gray-900">{figureOf(queueState, refused.length)}</div>
          </div>
          {/* The way in to the rows that already went out. It is a button as well as a count
              because those rows are a different read: without it the settled figures are in
              the database and reachable by no person. Pressing it shows the paid queue; the
              line under the heading offers the way back, so a reader who arrives here by
              accident is not stranded on a read they cannot decide from. */}
          <button
            type="button"
            aria-pressed={showingPaid}
            onClick={() => setScope(showingPaid ? "waiting" : "paid")}
            className={`flex cursor-pointer items-center gap-1 rounded-xl border px-4 py-2 text-center shadow-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-2 ${
              showingPaid
                ? "border-gray-900 bg-gray-900 text-white hover:border-gray-700 hover:bg-gray-800"
                : "border-gray-200 bg-white text-gray-900 hover:border-gray-400 hover:bg-gray-50"
            }`}
          >
            <div>
              <div className={`text-xs ${showingPaid ? "text-gray-300" : "text-gray-500"}`}>Paid</div>
              <div className="text-lg font-semibold">
                {figureOf(paidState, paidRows.length)}
              </div>
            </div>
            {/* A chevron, a hover state and a focus ring: with none of them this sat in a row
                of three static counts, same fill and same border, and the one control on the
                screen read as a fourth number. */}
            <ChevronRight className={`h-4 w-4 ${showingPaid ? "text-gray-300" : "text-gray-400"}`} />
          </button>
        </div>
      </div>

      {/* The switch itself, on the screen that works the queue it opens and closes: it used to be
          an environment variable, so the only way to change it was a deploy, and nothing on any
          screen said who had. Above the table because it decides whether the table can grow. */}
      <div className="mt-6">
        <WithdrawalsOpenCard />
      </div>

      {/* Above the table, not in it: inside the table's horizontal scroll the sentence is
          clipped at the right edge on a phone, and an error nobody can read without swiping
          sideways is the same as no error at all. */}
      {tableFailed ? (
        <div
          className="mt-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          role="alert"
        >
          Could not load the queue.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => (showingPaid ? paidQueue.refetch() : queue.refetch())}
          >
            Try again
          </button>
        </div>
      ) : null}

      {/* Below 1200 this is one card per row instead of a table. The breakpoint is measured:
          the seven columns' minimum content width is 780px, the card is the viewport less the
          280px sidebar, the page's padding and the scrollbar - 394px in the frames - so the
          table first fits at a 1174 viewport and 1200 is the first round width above it. At
          1024 the card is 630px, the table is 780px, and Approve, Decline, Mark paid and
          Payout failed all sat past its right edge: the screen an admin releases money from
          could not reach its own controls. It is the same shape row 1260 gave the
          reconciliation queue, and it is one DOM in both states - the header is the only thing
          that goes, each line carries its label in its place, and every row still holds
          exactly one set of controls. */}
      {/* The rail a request sits on can be retired under it: `stripe_connect` was retired on
          8 Dec 2026, a new request on it is refused, and an existing one is touched by
          nothing - not the decide path, not the seller's list, not the pay path, not the
          notifications. So the row waits at approved with no rail behind it, and the only
          reason it would ever be paid is that someone noticed. The count is the whole
          queue's, and the button is the way to the rows themselves, because a marker an
          admin has to scroll to is a marker nobody reads.

          The banner describes the hand path rather than closing the row: an approved
          request on a retired rail can only be paid out of band, so "Mark paid" is the one
          control that settles it and taking it away would strand the money. What the
          sentence has to say is that no payout leaves this system on its own - true of every
          rail here - and that this row cannot go by its rail at all. It used to say nothing
          could be sent to that destination automatically, which gave the retired rail as the
          reason for a fact about all of them, and an admin could read it backwards: that a
          live rail pays itself and only this one needs them. */}
      {!showingPaid && (retiredRailCount > 0 || retiredOnly) ? (
        <div
          role="status"
          className="mt-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          <p>
            {retiredRailSentence}
          </p>
          <button
            type="button"
            aria-pressed={retiredOnly}
            onClick={() => setRetiredOnly((on) => !on)}
            className="mt-2 cursor-pointer rounded-lg border border-amber-300 bg-white px-3 py-1 text-xs font-medium text-amber-900 hover:border-amber-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2"
          >
            {retiredOnly ? "Show the whole queue" : "Show only those rows"}
          </button>
        </div>
      ) : null}

      {/* The other half of the retired-rail story: the queue above lists requests, and a shop
          with a balance and no request is not a row on it. Its own read, so the queue's payload
          stays request-shaped and its count keeps meaning one thing. */}
      <ShopsWithoutALiveDestination railLabels={retiredRailLabels} />

      <div className="mt-6 rounded-2xl border border-gray-200 bg-white shadow-sm max-[1199px]:border-0 max-[1199px]:bg-transparent max-[1199px]:shadow-none">
        <Table containerClassName="max-[1199px]:!bg-none" className="max-[1199px]:block">
          <TableHeader className="max-[1199px]:hidden">
            <TableRow>
              <TableHead>Asked</TableHead>
              <TableHead className="w-[128px] whitespace-nowrap text-right">Amount</TableHead>
              {/* The read time sits under the column name rather than beside it: beside it, it
                  widened this column and took the room from Amount, which then broke
                  "250.00 EGP" across two lines on the figure an admin pays against. */}
              <TableHead className="w-[168px]">
                <div>After this request</div>
                {tableIsStale ? (
                  // A paused refetch behind figures already on screen. The payload's own read time
                  // is true but it is not the whole fact: nothing has re-read these figures since.
                  <div className="text-xs font-normal whitespace-nowrap text-gray-400">
                    as of the last read
                  </div>
                ) : figuresAsOfLabel ? (
                  <div className="text-xs font-normal whitespace-nowrap text-gray-400">
                    as of {figuresAsOfLabel}
                  </div>
                ) : null}
              </TableHead>
              <TableHead>Destination</TableHead>
              <TableHead>Status</TableHead>
              {showingPaid ? null : <TableHead className="text-right">Decision</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody className="max-[1199px]:block max-[1199px]:space-y-3">
            {tableBusy ? (
              <TableRow className="max-[1199px]:block max-[1199px]:rounded-xl max-[1199px]:border max-[1199px]:border-gray-200 max-[1199px]:bg-white max-[1199px]:p-4">
                <TableCell colSpan={showingPaid ? 5 : 6} className="py-6 text-gray-500 max-[1199px]:block max-[1199px]:p-0">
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
            {tablePaused ? (
              <TableRow className="max-[1199px]:block max-[1199px]:rounded-xl max-[1199px]:border max-[1199px]:border-gray-200 max-[1199px]:bg-white max-[1199px]:p-4">
                <TableCell colSpan={showingPaid ? 5 : 6} className="py-10 text-center text-gray-500 max-[1199px]:block max-[1199px]:p-0">
                  This queue has not been read yet. Nothing has gone wrong with it: the request is
                  waiting for a connection, and the rows will appear on their own when one returns.
                </TableCell>
              </TableRow>
            ) : null}
            {!tableBusy && !tableFailed && !tablePaused && tableRows.length === 0 ? (
              <TableRow className="max-[1199px]:block max-[1199px]:rounded-xl max-[1199px]:border max-[1199px]:border-gray-200 max-[1199px]:bg-white max-[1199px]:p-4">
                <TableCell colSpan={showingPaid ? 5 : 6} className="py-10 text-center text-gray-500 max-[1199px]:block max-[1199px]:p-0">
                  {showingPaid
                    ? "Nothing has been paid yet. A request appears here once the rail has sent it."
                    : "Nothing is waiting. Requests appear here the moment a seller asks."}
                </TableCell>
              </TableRow>
            ) : null}
            {tableRows.map((row) => {
              const settled = settledParts(row);
              const pill = statusPill(row);
              return (
              <TableRow
                key={row.id}
                className="max-[1199px]:block max-[1199px]:rounded-xl max-[1199px]:border max-[1199px]:border-gray-200 max-[1199px]:bg-white max-[1199px]:p-4 max-[1199px]:shadow-sm"
              >
                <TableCell className="text-gray-600 max-[1199px]:block max-[1199px]:p-0">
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
                  {/* Labelled, with the label on its own line. This column is narrow, and a
                      label printed in front of the value broke off its own value here: the
                      name wrapped, so the row read as one name said twice in two columns.
                      Stacked, the name can wrap as far as it needs and stays the thing under
                      its own label, which is what makes it comparable with the account name
                      beside it when the seller and the account holder are the same person. */}
                  {row.sellerName ? (
                    <div className="mt-1">
                      <div className="text-xs text-gray-400">Seller</div>
                      <div className="text-xs text-gray-600">{row.sellerName}</div>
                    </div>
                  ) : null}
                </TableCell>
                <TableCell className="whitespace-nowrap text-right font-medium tabular-nums text-gray-900 max-[1199px]:block max-[1199px]:p-0 max-[1199px]:pt-2 max-[1199px]:text-left max-[1199px]:text-lg max-[1199px]:font-semibold">
                  <span className="hidden text-xs font-normal uppercase tracking-wide text-gray-400 max-[1199px]:block">
                    Amount
                  </span>
                  {formatEgp((row.amountMinor) / 100)}
                </TableCell>
                <TableCell className="text-gray-600 max-[1199px]:block max-[1199px]:p-0 max-[1199px]:pt-2">
                  <span className="hidden text-xs uppercase tracking-wide text-gray-400 max-[1199px]:block">
                    After this request
                  </span>
                  {/* What the shop can be paid right now, from the same derivation the
                      seller's own screen uses. A dash means the figure could not be read,
                      which is not the same as zero. Whether the button refuses, warns or pays
                      anyway is a decision that is not made on this screen. */}
                  {/* A paid row is not waiting on this shop's balance, so the column that
                      says what is left after the request reads as a dash rather than as a
                      figure about a request that no longer waits. */}
                  {row.status !== "paid" && typeof row.availableMinor === "number" ? (
                    // A wallet under zero means availableMinor is 0, so printing the figure and
                    // then the shortfall under it says one fact twice, and the "0.00 EGP" above
                    // the reason invites reading it as "nothing to pay with". The reason
                    // replaces the figure instead, so each row carries one number about the
                    // shop and, when it applies, the sentence that explains it.
                    typeof row.owedMinor === "number" && row.owedMinor > 0 ? (
                      <div className="text-amber-700">
                        wallet is {formatEgp((row.owedMinor) / 100)} under zero
                      </div>
                    ) : (
                      <>
                        <div className="whitespace-nowrap">
                          {formatEgp((row.availableMinor) / 100)}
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
                <TableCell className="text-gray-600 max-[1199px]:block max-[1199px]:p-0 max-[1199px]:pt-2">
                  <span className="hidden text-xs uppercase tracking-wide text-gray-400 max-[1199px]:block">
                    Destination
                  </span>
                  <div>{row.methodType ? destinationLabel(String(row.methodType)) : "—"}</div>
                  <div className="text-xs text-gray-400">{row.methodMasked ?? ""}</div>
                  {/* The row's own snapshot of the destination type, which is what the send
                      path reads too: editing the destination cannot make a retired rail look
                      live on a request that is already waiting. */}
                  {isRetiredDestination(row.methodType) ? (
                    <div
                      className="mt-1 inline-block rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-900"
                      title={`${destinationLabel(String(row.methodType))} is retired, so this payout cannot go through it. It has to be paid by hand.`}
                    >
                      Rail retired
                    </div>
                  ) : null}
                  {/* The name on the account. The masked number says where the money goes and
                      never who owns it, so without this line the screen that releases money
                      asked someone to send it to an account they could not see the owner of. */}
                  {/* The label sits above the name, not in front of it, for the same reason as
                      the seller's name in Asked: at this width "Account name: <name>" broke
                      after the first word of the name, so the label and its value ended up on
                      different lines. */}
                  {row.holderName ? (
                    <div className="mt-1">
                      <div className="text-xs text-gray-400">Account name</div>
                      <div className="text-xs text-gray-600">{row.holderName}</div>
                    </div>
                  ) : null}
                  {/* Whether anybody has checked that name against the seller's identity. A
                      payout cannot be approved on an unchecked account, and saying so here
                      means the admin meets it before they open the modal, not after. */}
                  {row.destinationVerifiedStatus && row.destinationVerifiedStatus !== "verified" ? (
                    <div className="mt-1 inline-flex items-center whitespace-nowrap rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700 ring-1 ring-inset ring-amber-200">
                      Account not checked
                    </div>
                  ) : null}
                  {/* How old the destination is. A wallet or account opened minutes before a
                      request is what a takeover looks like, and this is the last screen where
                      a person can see it before the money leaves. */}
                  {row.destinationAddedAt ? (
                    <div className="mt-0.5 text-xs text-gray-400">
                      {destinationAgeLabel(row.destinationAddedAt)}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell className="max-[1199px]:block max-[1199px]:p-0 max-[1199px]:pt-2">
                  <span className="hidden text-xs uppercase tracking-wide text-gray-400 max-[1199px]:block">
                    Status
                  </span>
                  {/* A paid row answers a different question: what left, when, and under which
                      reference. The line replaces the pill rather than sitting under it, because
                      the pill can only say "Paid" - the figure, the day and the rail's reference
                      are what the reader came for, and they do not fit in a chip. */}
                  {settled ? (
                    // The reference is one string an admin matches against a bank line, so it
                    // is unbreakable and selected in one piece: plain text in this narrow
                    // column broke "TRX-7710" at its own hyphen. The date is held together the
                    // same way, and the leading amount may wrap where it needs to.
                    <>
                    <div className="text-sm text-gray-700">
                      {/* The clause carries the amber when the rail settled short, and only
                          then. The date and the reference stay muted: they read the same on a
                          short row as on an exact one, so colouring them would say the timing
                          or the reference was the problem. One clause, one figure, one
                          spelling - the shared formatter's. */}
                      <span className={settled.settledShort ? "font-medium text-amber-700" : undefined}>
                        {`settled ${settled.figure}`}
                      </span>
                      {settled.on ? (
                        <>
                          {" "}
                          <span className="whitespace-nowrap">{settled.on}</span>
                        </>
                      ) : null}
                      {settled.ref ? (
                        <>
                          {" "}
                          <span className="select-all whitespace-nowrap font-medium text-gray-900">
                            {`\u00b7 ref ${settled.ref}`}
                          </span>
                        </>
                      ) : null}
                    </div>
                    {/* Its own line under the settled one, outside it: the line keeps one
                        shape for every paid row, and a sentence appended to it would be stated
                        twice. A retired rail cannot have paid it, so the figure, the day and
                        the reference there are exactly what a rail settlement prints - this is
                        the only part of the row that says a person moved the money. */}
                    {settled.note ? (
                      <p className="mt-1 max-w-xs text-xs text-gray-500">{settled.note}</p>
                    ) : null}
                    {/* Who sent it. The approval names one admin and the payout can name another,
                        which is the whole reason the payer has a column of its own. */}
                    {row.paidBy ? (
                      <p className="mt-1 max-w-xs text-xs text-gray-400">
                        {`paid by ${row.paidByName ?? "an account that no longer exists"}`}
                      </p>
                    ) : null}
                    </>
                  ) : (
                  <>
                  <span
                    className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${
                      row.payRefusedAt ? "bg-amber-50 text-amber-700 ring-amber-200" : pill.className
                    }`}
                  >
                    {row.payRefusedAt ? "Did not pay" : pill.label}
                  </span>
                  {row.status === "declined" || row.status === "failed" ? (
                    // The decision is made on this screen, so the reason belongs on it. It was a
                    // `title` on the pill: readable by a mouse that happens to hover, invisible
                    // to a keyboard, a screenshot, and the admin reading the queue to decide the
                    // next request. The seller's own row prints the same note under the same chip,
                    // and being shown less than the person waiting is the wrong way round.
                    <p className="mt-1 max-w-xs text-xs text-gray-500">
                      {row.decisionNote ??
                        (row.status === "failed" ? "The bank sent the transfer back." : null)}
                    </p>
                  ) : null}
                  {decisionLine(row) ? (
                    <p className="mt-1 max-w-xs text-xs text-gray-400">{decisionLine(row)}</p>
                  ) : null}
                  {row.payRefusedAt ? (
                    <div className="mt-1 text-xs text-amber-700">
                      {row.payRefusedAvailableMinor == null ? (
                        // A row can carry the refusal without the figure it held - the column is
                        // nullable and a writer that did not read it writes null. `?? 0` printed
                        // "held 0.00 EGP", which is a fact about the seller's money that nobody
                        // measured; the sentence says what is known instead.
                        <>
                          The wallet could not cover the{" "}
                          {formatEgp((row.payRefusedSettledMinor ?? row.settledMinor ?? row.amountMinor) / 100)}{" "}
                          it tried to pay, and how much it held could not be read.
                        </>
                      ) : (
                        <>
                          The wallet held {formatEgp(row.payRefusedAvailableMinor / 100)} of the{" "}
                          {formatEgp((row.payRefusedSettledMinor ?? row.settledMinor ?? row.amountMinor) / 100)}{" "}
                          it tried to pay.
                        </>
                      )}
                    </div>
                  ) : null}
                  {row.payoutReference ? (
                    <div className="mt-1 text-xs text-gray-400">{row.payoutReference}</div>
                  ) : null}
                  </>
                  )}
                </TableCell>
                {/* No decision column on the paid scope: every cell in it is empty, and a
                    heading over nothing reads as a control that failed to load. */}
                {showingPaid ? null : (
                <TableCell className="text-right max-[1199px]:block max-[1199px]:p-0 max-[1199px]:pt-3">
                  <div className="flex flex-wrap items-center justify-end gap-2 max-[1199px]:justify-start">
                    {/* The actions follow the status, not "has it settled yet": pay only leaves
                        approved (`seller-withdrawal-decision.ts`), so "Mark paid" on a declined or
                        failed row was a button the route answers with a refusal - and "Payout
                        failed" on a declined one says the money moved when nobody sent it. A
                        button that cannot work teaches an admin to distrust the whole screen. */}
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
                    ) : row.status === "approved" ? (
                      <>
                        <Button size="sm" onClick={() => start(row, "pay")}>
                          <Send className="mr-1 h-3.5 w-3.5" />
                          Mark paid
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => start(row, "fail")}>
                          Payout failed
                        </Button>
                      </>
                    ) : null}
                  </div>
                </TableCell>
                )}
              </TableRow>
              );
            })}
          </TableBody>
        </Table>
        {/* Only where there are figures to explain: on the paid scope every "After this
            request" cell is a dash, and a footnote about figures under a column of dashes
            describes something that is not on the screen. */}
        {showingPaid ? null : (
          <p className="mt-3 px-4 text-xs text-gray-500">
            Each figure already has the shop&apos;s waiting requests taken off it, including the
            one on its own row.
          </p>
        )}
        {tableHasMore ? (
          <p className="mt-3 px-4 text-xs text-gray-500">
            {showingPaid
              ? "Showing the 100 most recently settled requests. Older ones are not on this page."
              : "Showing the 100 oldest waiting requests. The rest appear here as these are decided."}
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
            <p className="text-sm text-gray-500">
              {/* The pay hint says "what the rail actually paid ... its own transaction id",
                  which is false on a rail retired under an approved request: no rail paid it,
                  and the reference is a hand transfer's. The sentence a person reads first
                  cannot be the one that is wrong about the row they are looking at. */}
              {open.action === "pay" && isRetiredDestination(open.row.methodType)
                ? "Enter what was actually paid, not what was asked for, and the reference of the transfer that moved it."
                : ACTIONS[open.action].hint}
              {ACTIONS[open.action].needs === "promise"
                ? ` ${settlementChoicePrompt(open.row.methodType)}`
                : ""}
            </p>
            <div className="rounded-xl bg-gray-50 px-4 py-3 text-sm text-gray-700">
              <div>
                {formatEgp((open.row.amountMinor) / 100)} to{" "}
                {open.row.methodMasked ?? "the destination"}
              </div>
              {/* Who owns that account, and whose money it is. A name that does not match the
                  seller is the one thing on this screen nobody can see by looking at a masked
                  number, so both names sit on the same line and a difference is visible. */}
              <div className="mt-1 text-xs text-gray-600">
                Account name: {open.row.holderName ?? "not recorded"}
                {open.row.sellerName ? ` · Seller: ${open.row.sellerName}` : ""}
              </div>
            </div>
            {ACTIONS[open.action].needs === "promise" ||
            ACTIONS[open.action].needs === "payment" ? (
              accountChecked ? (
                <p className="text-xs text-emerald-700">
                  The account has been checked and the check is recorded on the request.
                </p>
              ) : (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                  <p>
                    Nobody has checked this account yet, and nothing can be paid to it until
                    someone has. Compare the account name above with the seller&apos;s identity
                    documents on the verifications screen - the ID front and back, the personal
                    photo, the signed contract - then record the check.
                  </p>
                  <Button
                    size="sm"
                    className="mt-2"
                    disabled={check.isPending}
                    onClick={() => check.mutate(open.row.id)}
                  >
                    {check.isPending ? "Recording…" : "I checked this account"}
                  </Button>
                </div>
              )
            ) : null}
            {open.row.settlementExpectation ? (
              <p className="text-xs text-gray-600">
                Promised to the seller at approval: {settlementExpectationLabel(open.row.settlementExpectation)}
              </p>
            ) : null}

            {ACTIONS[open.action].needs === "promise" ? (
              <>
                <label className="block text-sm">
                  <span className="font-medium text-gray-700">What the seller can expect</span>
                  <select
                    className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm"
                    value={promise}
                    onChange={(event) => setPromise(event.target.value)}
                  >
                    <option value="" disabled>
                      Choose one
                    </option>
                    {settlementChoicesFor(open.row.methodType).map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                  <span className="mt-1 block text-xs text-gray-500">
                    {settlementChoiceHelper(open.row.methodType)}
                  </span>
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
                  <span className="font-medium text-gray-700">
                    {isRetiredDestination(open.row.methodType)
                      ? "What was actually paid"
                      : "What the rail actually paid"}
                  </span>
                  <Input
                    className="mt-1"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={settled}
                    onChange={(event) => setSettled(event.target.value)}
                  />
                  <span className="mt-1 block text-xs text-gray-500">
                    {isRetiredDestination(open.row.methodType)
                      ? "From the transfer's confirmation, not from the request."
                      : "From the rail's confirmation, not from the request."}{" "}
                    The request asked for {formatEgp((open.row.amountMinor) / 100)}.
                  </span>
                </label>
                <label className="block text-sm">
                  <span className="font-medium text-gray-700">
                    {isRetiredDestination(open.row.methodType)
                      ? "The hand transfer's reference"
                      : "The rail's transaction id"}
                  </span>
                  <Input
                    className="mt-1"
                    value={reference}
                    onChange={(event) => setReference(event.target.value)}
                  />
                  {isRetiredDestination(open.row.methodType) ? (
                    <span className="mt-1 block text-xs text-gray-500">
                      This rail no longer pays, so this reference is a hand transfer&apos;s.
                    </span>
                  ) : null}
                </label>
                {isRetiredDestination(open.row.methodType) ? (
                  // Offered only where no rail could have paid it. On a rail that still pays the
                  // field has nothing to say and the note would reach the seller as their own
                  // status tooltip, so it is not on that form at all.
                  <label className="block text-sm">
                    <span className="font-medium text-gray-700">How the money moved</span>
                    <textarea
                      className="mt-1 w-full rounded-xl border border-gray-300 px-3 py-2.5 text-sm"
                      rows={3}
                      value={note}
                      onChange={(event) => setNote(event.target.value)}
                    />
                    <span className="mt-1 block text-xs text-gray-500">
                      Required: this destination&apos;s rail was retired, so the record has to
                      say how the money actually moved.
                    </span>
                    <span className="mt-1 block text-xs text-gray-500">
                      Say how you paid it, because this line is what the next person reads.
                      Without it the row reads like a rail settlement, and no rail could have
                      sent this.
                    </span>
                  </label>
                ) : null}
              </>
            ) : null}

            {decideError ? (
              <p
                role="alert"
                className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700 ring-1 ring-inset ring-red-200"
              >
                {decideError}
              </p>
            ) : null}

            <div className="flex justify-end gap-3 pt-2">
              <Button variant="outline" onClick={() => setOpen(null)}>
                Cancel
              </Button>
              <Button
                disabled={
                  decide.isPending ||
                  check.isPending ||
                  (ACTIONS[open.action].needs === "note" && note.trim().length === 0) ||
                  (ACTIONS[open.action].needs === "promise" && promise.trim().length === 0) ||
                  ((ACTIONS[open.action].needs === "promise" ||
                    ACTIONS[open.action].needs === "payment") &&
                    !accountChecked) ||
                  (ACTIONS[open.action].needs === "payment" &&
                    (reference.trim().length === 0 || Number(settled) <= 0)) ||
                  // A rail retired under an approved request cannot have paid it, so a pay
                  // there has to say how the money moved: the record is the only place the
                  // next reader can learn that a person sent it rather than the rail.
                  (ACTIONS[open.action].needs === "payment" &&
                    isRetiredDestination(open.row.methodType) &&
                    note.trim().length === 0)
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

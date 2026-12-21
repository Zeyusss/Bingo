"use client";

// The orders the expiry sweep could not settle, and the two things a person can do about
// them: take the row, and record what the payment did.
//
// Row 1193. The sweep hands an order to the queue instead of skipping it forever when the
// provider still reports its payment as open at the window's end, or when the provider could
// not be asked at all. The queue row is the record that a decision is owed; this screen is
// where a person gives it one.
//
// The due time is shown and marked past when it is, because an aging row and a fresh one look
// identical otherwise and nothing else in the system will say which is which.
//
// A decision lands on the order now (row 1139): payment_taken completes it, no_payment_taken cancels
// it, payment_refunded cancels it with the refund its record already answers in full, and
// still_unknown holds the row open. What each option will do is computed by the route
// (utils/order-expiry-decision) and arrives with the row, so the sentence beside an option and the
// write behind it are the same sentence - a label promising a landing the handler refuses would be a
// lie to the person deciding about someone else's money. Options the handler refuses are shown
// disabled with the reason, not hidden.

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useAdminStepUp, withStepUp } from "../../../utils/adminStepUp";
import { formatEgp } from "@packages/utils/currency";
import {
  WORK_ITEM_DECISIONS,
  decisionLabel,
  type WorkItemDecision,
} from "@packages/utils/reconciliation-work-decisions";
import { AlertTriangle, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";

const PAGE_SIZE = 20;
// The same floor the route enforces. Stated here as well so the button is disabled before the
// request rather than after it.
export const MIN_NOTE_LENGTH = 10;

// How tall the note box may grow: six lines of note, and no more. The box is border-box, so the
// height it needs is the 120px that six 20px lines occupy, plus a 1px border at each edge, plus one
// padding edge - a scrolled box shows its padding at one end and text at the other, so the visible
// text loses one padding edge, not two. 120 + 2 + 8 = 130. How much of a long note to show is a
// judgement, not a derived maximum: the route sets a minimum length and the column stores whatever
// it is given, so there is no length to compute a height from. The arithmetic is exact, and it is
// what keeps a box scrolled to its end showing six whole lines instead of slicing a seventh.
export const NOTE_BOX_MAX_HEIGHT_PX = 130;

const growNoteBox = (box: HTMLTextAreaElement) => {
  // Where the box was scrolled to, read before the measurement. Setting the height to "auto" makes
  // the box fit its text, which leaves no overflow, and scrollTop clamps to 0 - so without putting
  // this back, every keystroke past the cap jumps the view to the top of the note.
  const top = box.scrollTop;
  // "auto" first, or the box can only ever grow: scrollHeight of a box already taller than its text
  // reports the taller height, so a note that shrinks would keep the old one.
  box.style.height = "auto";
  // scrollHeight is the height of the text plus the padding, and this box is border-box, so the
  // borders have to be added back: without them a two-row note is 2px short of its own text and the
  // browser answers with a scrollbar on a note that fits.
  const borders = box.offsetHeight - box.clientHeight;
  box.style.height = `${Math.min(box.scrollHeight + borders, NOTE_BOX_MAX_HEIGHT_PX)}px`;
  // Put back after the measurement, so the box keeps the reader's place instead of moving it.
  box.scrollTop = top;
};

/** One decision, as the route plans it for this row's order. */
export type WorkItemOption = {
  decision: WorkItemDecision;
  label: string;
  sentence: string;
  enabled: boolean;
  disabledReason: string | null;
  /** The amount the refund option records, in minor units. Null for every other decision. */
  refundAmountMinor: number | null;
};

export type WorkItemRow = {
  id: string;
  subjectId: string;
  queue: string;
  reasonCode: string;
  ownerId: string | null;
  dueAt: string;
  createdAt: string;
  /** Why this row exists, in the order's own words. */
  whyItIsHere?: string;
  /** Set when a person held this row open because the money could not be read. */
  held?: { at: string; by: string | null; reason: string | null } | null;
  /** What each decision would do to this order. Built server-side from the same plan the handler runs. */
  options?: WorkItemOption[];
  order: {
    id: string;
    status: string;
    total: number | null;
    paymentMethod?: string | null;
    refundStatus?: string | null;
    user?: { id: string; name: string } | null;
    shop?: { id: string; name: string } | null;
  } | null;
};

/** What a person has typed about one row: the decision and the note that records why. Held
 * together and keyed by the row it is about, so a note cannot exist without its row. */
export type WorkDraft = {
  id: string;
  decision: WorkItemDecision | "";
  note: string;
};

/** The one place a decision reaches the wire, and the only thing that decides whether it may.
 *
 * It refuses when there is nothing to record: no draft at all, a draft that belongs to another
 * row, or a draft with no decision chosen. It returns whether it recorded anything, so a caller
 * can tell the two apart, and it is exported so the rule can be exercised without a browser.
 *
 * The disabled attribute on the button is a hint to the browser, not a rule: this is the rule.
 */
export const recordDraft = (
  draft: WorkDraft | null,
  itemId: string,
  onDecide: (id: string, decision: WorkItemDecision, note: string) => void,
): boolean => {
  if (!draft || draft.id !== itemId || !draft.decision) return false;
  onDecide(itemId, draft.decision, draft.note.trim());
  return true;
};

// What the queue row's code means, in a sentence. Two codes, because they are two people's
// problems: a payment the provider still reports as open is a money question, an unreadable
// provider is a vendor question.
const REASON_SENTENCE: Record<string, string> = {
  payment_unconfirmed_at_expiry:
    "The provider still reported this order's payment as open when the checkout window ended.",
  provider_unreachable_at_expiry:
    "The provider could not be asked what this order's payment did when the checkout window ended.",
};

/** The options for a row the route sent without them, so an older payload cannot break the screen. */
export const fallbackOptions = (): WorkItemOption[] =>
  WORK_ITEM_DECISIONS.map((decision) => ({
    decision,
    label: decisionLabel(decision),
    sentence: "",
    enabled: true,
    disabledReason: null,
    refundAmountMinor: null,
  }));

export const reasonSentence = (code: string): string =>
  REASON_SENTENCE[code] ?? `Queued for a reason this screen does not know (${code}).`;

/** How the due time reads, and whether it has passed. */
export const dueState = (dueAt: string, now: Date): { overdue: boolean; label: string } => {
  const ms = new Date(dueAt).getTime() - now.getTime();
  if (!Number.isFinite(ms)) return { overdue: false, label: "Due time not recorded" };
  const hours = Math.round(Math.abs(ms) / (60 * 60 * 1000));
  if (ms >= 0) return { overdue: false, label: hours < 1 ? "Due now" : `Due in ${hours}h` };
  return { overdue: true, label: hours < 1 ? "Overdue" : `Overdue by ${hours}h` };
};

export type WorkQueueProps = {
  items: WorkItemRow[];
  now: Date;
  busyId?: string | null;
  /**
   * Whether the read behind this list failed. An empty list is two different facts - nothing is
   * waiting, or nothing was read - and the screen said the first while meaning the second, under an
   * error card that most people scroll past. The component cannot tell them apart from `items`, so
   * the caller that made the read says which it was.
   */
  readFailed?: boolean;
  /**
   * Whether a read is in flight. A read that has not finished has not succeeded either, so the empty
   * card waits for it: on the first paint of this screen the list is empty and nothing has been read
   * yet, and "Nothing is waiting" was printed for that stretch too.
   */
  loading?: boolean;
  onTake: (id: string) => void;
  onDecide: (id: string, decision: WorkItemDecision, note: string) => void;
};

export const ReconciliationWorkQueue: React.FC<WorkQueueProps> = ({
  items,
  now,
  busyId = null,
  readFailed = false,
  loading = false,
  onTake,
  onDecide,
}) => {
  // The draft belongs to a row, not to the screen. It used to be three independent pieces of
  // state - the open row's id, a decision and a note - so the note existed whether or not a row
  // was open, and the only thing keeping one row's note off another row was a reset sitting
  // inside the click handler that opened a row. Keyed here, a note cannot exist without the row
  // it is about, and a draft for a row that has left the queue is never read by anything.
  const [draft, setDraft] = useState<WorkDraft | null>(null);
  const noteTooShort = (draft?.note ?? "").trim().length < MIN_NOTE_LENGTH;
  // No initial selection, on purpose. payment_taken used to be the default, and it is the one
  // value of the four that asserts money was taken: a person could open a row, type a note and
  // record a sale without ever choosing it. The decisions module already argues this shape out
  // for still_unknown - "a decision, with a name and a time on it, and never a default" - and
  // the argument is stronger for the value that records a sale.
  const noDecision = !draft?.decision;
  // The sentence for the option the person has chosen: what this decision will do to the order.
  const chosenSentence = draft?.decision
    ? (items.find((row) => row.id === draft.id)?.options ?? []).find((option) => option.decision === draft.decision)
        ?.sentence ?? null
    : null;

  if (items.length === 0) {
    // The read comes first: while one is in flight the last answer is not the current one, so the
    // card says that a read is happening - the same precedence the header uses, because two lines
    // on one screen disagreeing about the same fact is the defect this row is about.
    //
    // A failed read is not an empty queue. The card that says "nothing is waiting" is a statement
    // about every order the sweep could not settle, and a screen that could not reach the queue
    // knows nothing about them - so the same zero is read as the same fact, and the operator moves
    // on. The unread card says only what the screen knows: the list was not read.
    if (loading) {
      return (
        <div
          data-testid="work-queue-reading"
          className="rounded-lg border border-gray-200 bg-white p-6 text-sm text-gray-600"
        >
          Reading the queue...
        </div>
      );
    }
    if (readFailed) {
      return (
        <div
          data-testid="work-queue-unread"
          className="rounded-lg border border-gray-200 bg-white p-6 text-sm text-gray-600"
        >
          This list could not be read, so nothing here says the queue is empty.
        </div>
      );
    }
    return (
      <div
        data-testid="work-queue-empty"
        className="rounded-lg border border-gray-200 bg-white p-6 text-sm text-gray-600"
      >
        Nothing is waiting. Every order the expiry sweep could not settle has a decision
        recorded against it.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-gray-600">
        Each row is an order whose payment was still open, or could not be read, when its
        checkout window ended. Recording what the payment did lands on the order: a sale completes
        it, no payment cancels it, and a refund cancels it with the money its record already shows.
        An option this order cannot take is shown with the reason rather than hidden.
      </p>
      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white max-[1439px]:overflow-visible max-[1439px]:border-0 max-[1439px]:bg-transparent">
        <table className="min-w-full text-sm max-[1439px]:block">
          <thead className="bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500 max-[1439px]:hidden">
            <tr>
              <th className="px-4 py-3">Order</th>
              <th className="px-4 py-3">Why it is here</th>
              <th className="px-4 py-3">Due</th>
              <th className="px-4 py-3">Owner</th>
              <th className="px-4 py-3">Decision</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 max-[1439px]:block max-[1439px]:divide-y-0">
            {items.map((item) => {
              const due = dueState(item.dueAt, now);
              const isOpen = draft?.id === item.id;
              return (
                <tr
                  key={item.id}
                  data-testid={`work-item-${item.id}`}
                  className="max-[1439px]:mb-3 max-[1439px]:grid max-[1439px]:grid-cols-[minmax(0,1fr)_auto] max-[1439px]:gap-x-4 max-[1439px]:gap-y-1 max-[1439px]:rounded-xl max-[1439px]:border max-[1439px]:border-gray-200 max-[1439px]:bg-white max-[1439px]:p-4"
                >
                  <td className="px-4 py-3 align-top max-[1439px]:col-start-1 max-[1439px]:row-start-1 max-[1439px]:px-0 max-[1439px]:py-0">
                    <div className="font-medium text-gray-900">{item.subjectId}</div>
                    <div className="text-xs text-gray-500">
                      {item.order
                        ? `${item.order.status} · ${item.order.total != null ? formatEgp(item.order.total) : "the total could not be read"} · ${item.order.user?.name ?? "unknown buyer"}`
                        : "the order row is gone; the queue row is the only record"}
                    </div>
                  </td>
                  <td className="px-4 py-3 align-top text-gray-700 max-[1439px]:col-span-2 max-[1439px]:row-start-2 max-[1439px]:px-0 max-[1439px]:py-0 max-[1439px]:text-xs max-[1439px]:before:mr-1 max-[1439px]:before:text-gray-500 max-[1439px]:before:content-['Why']">
                    <div>{item.whyItIsHere ?? reasonSentence(item.reasonCode)}</div>
                    {item.held ? (
                      <div className="mt-1 rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">
                        Held open {item.held.by ? `by ${item.held.by} ` : ""}because the money could not be
                        read. {item.held.reason ?? ""}
                      </div>
                    ) : null}
                  </td>
                  <td className="px-4 py-3 align-top max-[1439px]:col-start-2 max-[1439px]:row-start-1 max-[1439px]:px-0 max-[1439px]:py-0 max-[1439px]:text-right max-[1439px]:text-xs">
                    <span
                      className={
                        due.overdue
                          ? "inline-flex items-center gap-1 rounded bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700"
                          : "text-gray-700"
                      }
                    >
                      {due.overdue ? <AlertTriangle size={12} /> : null}
                      {due.label}
                    </span>
                  </td>
                  <td className="px-4 py-3 align-top text-gray-700 max-[1439px]:col-start-1 max-[1439px]:row-start-3 max-[1439px]:px-0 max-[1439px]:py-0 max-[1439px]:text-xs max-[1439px]:before:mr-1 max-[1439px]:before:text-gray-500 max-[1439px]:before:content-['Owner:']">
                    {item.ownerId ? (
                      <span title={item.ownerId}>Taken</span>
                    ) : (
                      <button
                        type="button"
                        className="rounded border border-gray-300 px-2 py-1 text-xs font-medium hover:bg-gray-50"
                        disabled={busyId === item.id}
                        onClick={() => onTake(item.id)}
                      >
                        Take it
                      </button>
                    )}
                  </td>
                  <td className="px-4 py-3 align-top max-[1439px]:col-span-2 max-[1439px]:row-start-4 max-[1439px]:mt-2 max-[1439px]:border-t max-[1439px]:border-gray-100 max-[1439px]:px-0 max-[1439px]:pb-0 max-[1439px]:pt-3">
                    {isOpen ? (
                      <div className="space-y-2">
                        {/* The options arrive from the route with the order state each produces, so a
                            person choosing between them sees what will happen rather than a label.
                            There is no "Choose one" option on purpose: with no empty choice a picked
                            radio cannot be un-picked, and moving between them is how the answer
                            changes. */}
                        <div className="space-y-1" role="radiogroup" aria-label="What the payment did">
                          {(item.options ?? fallbackOptions()).map((option) => {
                            const chosen = draft?.decision === option.decision;
                            return (
                              <label
                                key={option.decision}
                                className={
                                  option.enabled
                                    ? "flex cursor-pointer items-start gap-2 text-xs text-gray-800"
                                    : "flex cursor-not-allowed items-start gap-2 text-xs text-gray-400"
                                }
                              >
                                <input
                                  type="radio"
                                  className="mt-0.5"
                                  name={`decision-${item.id}`}
                                  checked={chosen}
                                  disabled={!option.enabled || busyId === item.id}
                                  onChange={() =>
                                    setDraft((current) =>
                                      current && current.id === item.id
                                        ? { ...current, decision: option.decision }
                                        : current,
                                    )
                                  }
                                />
                                <span>
                                  {option.label}
                                  {option.refundAmountMinor != null
                                    ? ` (${formatEgp(option.refundAmountMinor / 100)})`
                                    : ""}
                                  {option.enabled ? null : (
                                    <span className="block text-gray-500">{option.disabledReason}</span>
                                  )}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                        {chosenSentence ? <p className="text-xs text-gray-600">{chosenSentence}</p> : null}
                        <textarea
                          aria-label="What you found"
                          // resize-none because the box grows by itself and a drag handle beside a
                          // growing box is a second, conflicting way to size it. py-2 rather than
                          // py-1 so a line straddling the cap hides in the padding instead of landing
                          // on the border: the cap is 130 and a 20px line does not divide into it.
                          className="w-full resize-none overflow-y-auto rounded border border-gray-300 px-2 py-2 text-sm"
                          rows={2}
                          placeholder="What you found"
                          value={draft?.note ?? ""}
                          onChange={(event) => {
                            const value = event.target.value;
                            growNoteBox(event.currentTarget);
                            setDraft((current) =>
                              current && current.id === item.id
                                ? { ...current, note: value }
                                : current,
                            );
                          }}
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            className="rounded bg-gray-900 px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
                            disabled={noDecision || noteTooShort || busyId === item.id}
                            onClick={() => recordDraft(draft, item.id, onDecide)}
                          >
                            Record decision
                          </button>
                          <button
                            type="button"
                            className="text-xs text-gray-600 underline"
                            onClick={() => setDraft(null)}
                          >
                            Cancel
                          </button>
                        </div>
                        {noDecision ? (
                          <p className="text-xs text-gray-500">
                            Nothing is chosen for you. Pick one before recording this row.
                          </p>
                        ) : noteTooShort ? (
                          <p className="text-xs text-gray-500">
                            The note is the record of why this row left the queue.
                          </p>
                        ) : null}
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="rounded border border-gray-300 px-2 py-1 text-xs font-medium hover:bg-gray-50"
                        onClick={() => setDraft({ id: item.id, decision: "", note: "" })}
                      >
                        Record what the payment did
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

const ReconciliationWorkPage: React.FC = () => {
  // A decision here completes an order or cancels one, so it needs a code inside the window;
  // the same prompt the other money screens use.
  const stepUp = useAdminStepUp();
  const [items, setItems] = useState<WorkItemRow[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [heldTotal, setHeldTotal] = useState(0);
  // True from the first paint: this screen opens by reading, and a `false` here said "not loading"
  // for the frame before the effect ran - which is the frame the empty card was printed in.
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Kept apart from `error`, because a decision that fails to record is an error on a screen whose
  // read succeeded: the count above it is still a real count, and the queue below is still the rows
  // it read. Only a failed read makes the number and the empty card untrustworthy.
  const [readFailed, setReadFailed] = useState(false);
  const now = useMemo(() => new Date(), [items]);

  const load = useCallback(async (nextPage: number) => {
    setLoading(true);
    setError(null);
    try {
      const res = await axiosInstance.get("/order/api/admin-reconciliation-work-items", {
        params: { page: nextPage, limit: PAGE_SIZE },
        withCredentials: true,
      });
      setItems(res.data.items ?? []);
      setTotalPages(Math.max(1, res.data.totalPages ?? 1));
      setTotal(res.data.total ?? 0);
      setHeldTotal(res.data.held?.total ?? 0);
      setReadFailed(false);
    } catch (loadError: any) {
      setError(loadError?.response?.data?.message ?? "The queue could not be read.");
      setReadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(page);
  }, [load, page]);

  const take = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await axiosInstance.post(`/order/api/admin-reconciliation-work-items/${id}/take`, {}, { withCredentials: true });
      await load(page);
    } catch (takeError: any) {
      setError(takeError?.response?.data?.message ?? "That row could not be taken.");
    } finally {
      setBusyId(null);
    }
  };

  const decide = async (id: string, decision: WorkItemDecision, note: string) => {
    setBusyId(id);
    setError(null);
    try {
      await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(
          `/order/api/admin-reconciliation-work-items/${id}/decide`,
          { decision, note },
          { withCredentials: true },
        )
      );
      await load(page);
    } catch (decideError: any) {
      setError(decideError?.response?.data?.message ?? "That decision could not be recorded.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="p-6">
      <div className="mb-4 flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Expiry decisions</h1>
          {loading ? (
            <p data-testid="work-queue-count-reading" className="text-sm text-gray-600">
              Reading the queue...
            </p>
          ) : readFailed ? (
            // No count rather than a zero: the number in `total` is whatever the last successful
            // read left there, and printing it as this screen's answer is how a failed read becomes
            // "0 rows waiting for a person".
            <p data-testid="work-queue-count-unread" className="text-sm text-gray-600">
              The queue could not be read, so no count is shown.
            </p>
          ) : (
            <p data-testid="work-queue-count" className="text-sm text-gray-600">
              {total} row{total === 1 ? "" : "s"} waiting for a person.
              {heldTotal > 0 ? ` ${heldTotal} of them held open because the money could not be read.` : ""}
            </p>
          )}
        </div>
        <button
          type="button"
          className="inline-flex items-center gap-2 rounded border border-gray-300 px-3 py-1.5 text-sm"
          onClick={() => load(page)}
          disabled={loading}
        >
          <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
          Refresh
        </button>
      </div>

      {error ? (
        <div className="mb-4 rounded border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      ) : null}

      <ReconciliationWorkQueue
        items={items}
        now={now}
        busyId={busyId}
        readFailed={readFailed}
        loading={loading}
        onTake={take}
        onDecide={decide}
      />

      {totalPages > 1 ? (
        <div className="mt-4 flex items-center justify-center gap-3 text-sm">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border border-gray-300 px-2 py-1 disabled:opacity-50"
            onClick={() => setPage((current) => Math.max(1, current - 1))}
            disabled={page <= 1}
          >
            <ChevronLeft size={14} /> Previous
          </button>
          <span className="text-gray-600">
            Page {page} of {totalPages}
          </span>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border border-gray-300 px-2 py-1 disabled:opacity-50"
            onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
            disabled={page >= totalPages}
          >
            Next <ChevronRight size={14} />
          </button>
        </div>
      ) : null}
    </div>
  );
};

export default ReconciliationWorkPage;

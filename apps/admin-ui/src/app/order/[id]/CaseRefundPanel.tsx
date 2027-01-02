'use client'
import { useEffect, useState } from 'react';
import Image from "next/image";
import { CheckCircle2, Loader2 } from "lucide-react";
import axiosInstance from 'apps/admin-ui/src/utils/axiosInstance';
import { stepUpPrompt, withStepUp } from '../../../utils/adminStepUp';
import { formatEgp } from "../../../utils/format-currency";
import { toMinorUnits } from "@packages/utils/currency";
import { OPERATOR_REOPEN_REFUSAL_UNREACHED } from "@packages/utils/operator-cancel-copy";
import { PAYOUT_NOTE_MIN_CHARS, payoutNoteIsASentence } from "@packages/utils/case-note";
import { noRefundConfirmation, REOPEN_SENTENCE, REPLACEMENT_SENTENCE } from "../../../utils/case-close-copy";
import { caseRefusalCopy, splitRefusalText } from "./case-refusal-copy";
import { caseHandRefundPrice, type CaseHandRefundPrice } from "@packages/utils/order-status";
import { casePanelRefundWord, caseStateWords as stateWords } from "../../../utils/order-refund-state";
import { stateOf } from "@packages/utils/refund-in-flight";
import {
  actorWords,
  ago,
  caseStateWord,
  caseTypeWord,
  isUndecidedCase,
  eventWhen,
  eventWords,
  refundAttributedFigure,
  sellerAnsweredCell,
  sellerClockCell,
} from "../../../utils/case-words";


// A refusal's code is the thing an operator reads out and support finds the repair by, so it is drawn
// as a token rather than as one more word inside the paragraph: monospace, its own background, no copy
// button - the operator selects it the way they select anything else, and a control here would be one
// more thing on a line that is already bad news.
const RefusalText = ({ text }: { text: string }) => {
  // The dividing lives in `splitRefusalText`, which is cased; this only draws the three parts.
  const parts = splitRefusalText(text);
  if (!parts) return <>{text}</>;
  return (
    <>
      {parts.before}
      <code className="rounded bg-gray-700 px-1 py-0.5 font-mono text-[0.85em] text-gray-100">{parts.code}</code>
      {parts.after}
    </>
  );
};

/**
 * The screen a hand refund was missing.
 *
 * A cash-on-delivery refund is paid out by a person: the decision writes the
 * order and the case to `manual_pending`, and the money moves outside this
 * system. The route that records the payout has existed all along
 * (POST /order/cases/:id/settle-refund); nothing in the dashboard could reach
 * it, so a hand refund was only ever finished by calling the API by hand. The
 * refunds queue refuses these rows on purpose - settling one there would flip
 * the order and leave the case waiting with no ledger row - and sends a person
 * to the order, which had no case panel.
 *
 * This panel records that a payout happened. It moves no money itself: the
 * click says "I paid the buyer", and the case route writes the ledger row, the
 * case's state and the buyer's notice.
 *
 * The figure it names is the route's own arithmetic, not the decision's amount.
 * The route records the decision less what the payment provider has returned
 * since the decision was made, so this screen prices the same way from the same
 * two numbers (row 1300). A screen that names one figure while the ledger
 * records another is worse than the overpayment it came from: the money leaves
 * and the record disagrees.
 */

/**
 * A case id, branded.
 *
 * Two ids are in scope in this panel and they are not interchangeable: the reads take the order
 * id and every write addresses the case. The row parameter makes a bare string unrepresentable,
 * but `CaseRow.id` was a plain `string`, so `caseWrite({ id: orderId }, "decision")` still
 * compiled - the object literal satisfied `Pick<CaseRow, "id">` because an order id is a string
 * too. The only thing standing between that shape and a wrong write was an executed case whose
 * fixture separates the two ids, which a seventh action added through this helper need not have.
 *
 * The brand is what closes it: an id that came from an order is not a `CaseId`, so the call is a
 * compile error rather than a missing fixture. It costs nothing at runtime - it is a string with
 * a phantom field - and no URL changes, which is why it lands on its own.
 */
export type CaseId = string & { readonly __caseId: unique symbol };

/**
 * The one way a case id enters this panel: the row the read returns.
 *
 * **Compile-time only.** The brand is a phantom field, so it is erased at runtime: nothing here
 * throws, refuses or checks anything in a browser, and a row carrying an order id would still
 * render and still post. What the brand buys is that the wrong id cannot be written in this file
 * - `caseWrite({ id: orderId }, "decision")` does not compile - and that is the whole of it. Read
 * it as a type guarantee and not as a guard, because the next handler to arrive will trust
 * whatever this comment says.
 *
 * Kept a named function rather than a cast at each assignment so there is a single place to look
 * at when the question is "where does a case id come from", and so a future read that returns a
 * different id shape has one line to change.
 */
export const asCaseId = (value: string): CaseId => value as CaseId;

/**
 * A row from the panel's own read, with its id branded at that boundary.
 *
 * The read's payload is `any` - axios - so the brand cannot reach into it on its own; this is the
 * one place it is applied, and every server row the panel stores goes through it. A payload that
 * is not a row - null, not an object, or an id that is missing, blank or not a string - stays or
 * becomes null, so the refresh paths that write `caseRowOf(next) ?? row` keep the row they had
 * rather than replacing it with an empty one.
 */
export const caseRowOf = (payload: any): CaseRow | null => {
  if (!payload || typeof payload !== "object") return null;
  const id = (payload as { id?: unknown }).id;
  // Payload shape only. A row is usable when it carries a non-empty string id; a missing, blank
  // or non-string one is not a row, and branding it would invent a case id out of nothing - a
  // blank string is a `CaseId` to the compiler and no case to the server. This is not a check
  // that the string belongs to a case: that is the brand's compile-time job and nothing here can
  // establish it at runtime.
  if (typeof id !== "string" || id.trim() === "") return null;
  // The status is normalised here, where the row arrives, and not at each comparison: this panel
  // reads it in eight places, three of them comparisons and five that print it, and one of those
  // comparisons already remembered to trim while the next one did not. A padded `manual_pending` missed the hand-payout arm, so the
  // operator's reference field and "I paid this by hand" control disappeared from a case the buyer
  // is still being told will be paid by hand. Reading it once means no comparison has to remember.
  return {
    ...payload,
    id: asCaseId(id),
    ...(typeof payload.refundStatus === "string" ? { refundStatus: stateOf(payload.refundStatus) } : {}),
  };
};

export type CaseRow = {
  id: CaseId;
  refundStatus?: string | null;
  // The case's own facts, which the panel reads to say what it is looking at before
  // it offers a control. A decided case and an undecided one are the same component
  // and not the same screen: the gate on the order page used to keep the second out,
  // so every sentence here described a decided case.
  type?: string | null;
  openedAt?: string | null;
  adminRequestAt?: string | null;
  adminRequestDueAt?: string | null;
  sellerAnsweredAt?: string | null;
  sellerMessagedAt?: string | null;
  decisionOutcome?: string | null;
  reasonCode?: string | null;
  /** Row 1302: a decided case is closed to further decisions; reopen is its control. */
  decidedAt?: string | null;
  // The decision's own amount, which is what the settle route prices from. The queue's
  // cap (refundOwedMinor) is deliberately not read here: it is frozen when the row is
  // parked, and this screen has to name the figure the ledger will record.
  decisionAmountMinor?: number | null;
  refundOwedMinor?: number | null;
  status?: string | null;
  // The case sweep's mark (case-sweep.job.ts, handPayoutOverdueWhere): a decision over a day
  // old whose payout nobody recorded. The declaration control is drawn on this and not on
  // "waiting", because a waiting row that is not stamped has nothing to declare - the route
  // refuses it, and a button whose only outcome is a refusal is not a control.
  handPayoutOverdueAt?: string | null;
};

/**
 * One line of the case's own log, as the route returns it. The panel draws these so a
 * person deciding a case can read what passed between the buyer and the seller instead
 * of deciding it from a state word.
 */
type CaseEvent = {
  id?: string;
  at?: string | null;
  actorType?: string | null;
  kind?: string | null;
  amountMinor?: number | null;
  metadata?: unknown;
  reasonCode?: string | null;
  note?: string | null;
};

/** Row 1302: what the server says about reopening this case, from the route's own rule. */
/** The actions whose refusals this panel draws, each beside the button that raised it. */
type FailureSource = "close" | "part" | "refund" | "settle" | "reopen" | "declare";

type ReopenState = { available: boolean; refusal: { code: string; message: string } | null } | null;

// The money's words come from `packages/utils/refund-copy`, which is where every state in the shared
// union has a label already. This used to dress the two states that happened to be on hand here and
// let every other value through as its own enum with the underscores swapped, which is how "manual
// settled" reached an admin's screen while the order list called the same row "Refund paid by hand"
// (row 2617). A value outside the union keeps the enum's words: the order's column can read
// `partially_refunded`, which no case row carries and no label names, and inventing a word for it here
// would be the second vocabulary this exists to remove.
// The read's three answers, kept apart: `true` and `false` are answers and an absent key is not one.
// Every setter goes through this, because `=== true` on its own turns an unanswered lookup into
// "nobody paid" - the shape that printed two words for one payout on one screen (row 2617).
const handPayoutAnswerIn = (data: any): boolean | undefined =>
  typeof data?.handPayoutRecorded === "boolean" ? data.handPayoutRecorded : undefined;

// The figure that belongs to that answer: what a person is recorded as having paid this case by hand,
// in minor units. Absent when the read did not answer it, and absent is not 0 - a sentence that needs
// a figure falls back to the unnamed one rather than printing a figure nobody measured.
const handPayoutMinorIn = (data: any): number | undefined =>
  typeof data?.handPayoutRecordedMinor === "number" &&
  Number.isFinite(data.handPayoutRecordedMinor) &&
  data.handPayoutRecordedMinor > 0
    ? data.handPayoutRecordedMinor
    : undefined;

/**
 * The reference the hand payout was recorded with, in the same three states the answer above has.
 *
 * A string is the reference. Null is the ledger's own answer that the payout carries none - a payout
 * recorded before the settle route required one - and it has to print as that sentence rather than as
 * nothing, because an absent reference on a cash refund is the fact a person reconciling the transfer
 * is looking for. An absent key is a read that did not answer, and it must not print the sentence
 * about a payout that has no reference: that would be this screen inventing a fact from a failed read.
 */
const handPayoutReferenceIn = (data: any): string | null | undefined => {
  if (typeof data?.handPayoutReference === "string") return data.handPayoutReference;
  if (data?.handPayoutReference === null) return null;
  return undefined;
};

/**
 * The memo a hand refund left on the ORDER, and the three states it can be in.
 *
 * Not the case's payout answer, and deliberately a separate value: the ledger row this comes from is
 * keyed to the order with no case on it, so it cannot say whether this case's payer claim was paid -
 * and a screen that printed it inside that sentence would attribute an order's hand refund to a case,
 * which is the misattribution row 2617 exists for. The panel prints it as its own line.
 *
 * `read_failed` is kept apart from `none` on purpose: the ledger read threw, and rendering that as
 * "no memo" would print a clean ordinary row over a question nobody answered.
 */
type HandPayoutMemoPayload =
  | { state: "recorded"; memo: string }
  | { state: "none" }
  | { state: "read_failed" };

const handPayoutMemoIn = (data: any): HandPayoutMemoPayload | null => {
  const value = data?.handPayoutMemo;
  if (!value || typeof value !== "object") return null;
  if (value.state === "recorded" && typeof value.memo === "string" && value.memo.trim() !== "") {
    return { state: "recorded", memo: value.memo };
  }
  if (value.state === "none" || value.state === "read_failed") return { state: value.state };
  // A state this build does not know is `read_failed`, not silence. Silence is the right answer to a
  // server that does not send the field at all (the branch above), but an answer this build cannot
  // read is a read that failed to reach us - and the state's whole property is that every branch
  // prints less than or equal to the truth, which only holds if an unknown state prints something.
  // Left as silence, the property would depend on the union being closed by convention with nothing
  // enforcing it, and a future server state meaning "the read failed" would render as nothing.
  return { state: "read_failed" };
};


// Row 1326. The states that name no figure each end with the same second fact: what the
// close does when it is there, or what is missing when it is not. It used to end with
// "this case needs closing without a hand payout" in both cases, which on an order that
// does not read as refunded pointed at a control that was not on the screen - the route
// refuses that row, and the person reading it had no way to tell why.
//
// The unreadable state gets its own ending. It cannot say the order holds no evidence that
// the money came back, because the first sentence has just said the order does not record
// what came back: the honest second half is that the order does not read as refunded and
// the screen cannot tell.
const closeExit = (closeOnly: boolean, cannotRead = false): string =>
  closeOnly
    ? "The order reads as refunded, so this case can be closed from here without a hand payout."
    : cannotRead
      ? "The order does not read as refunded, so this case cannot be closed from here yet, and this screen cannot tell whether the money came back."
      : "The order does not read as refunded, so this case cannot be closed from here yet: nothing on it says the money came back.";

// What the panel says when the payment provider has already covered the decision. The
// sentence is the same one that shipped, and it gains a figure only when the money that
// came back is more than the decision: "the whole of this decision" is true there and
// understates it, because the buyer received more than was awarded and nothing on the
// screen said so. A person reading this is checking the refund at the provider, so the
// figure they are checking is named.
const coveredSentence = (returnedMinor: number | null, decisionMinor: number): string => {
  if (returnedMinor !== null && returnedMinor > decisionMinor) {
    const over = returnedMinor - decisionMinor;
    return `The payment provider has returned ${formatEgp(returnedMinor / 100)} to the buyer against a ${formatEgp(decisionMinor / 100)} decision, which is ${formatEgp(over / 100)} more than was awarded, so there is nothing to pay by hand. Check the refund at the provider. `;
  }
  return "The payment provider has already returned the whole of this decision to the buyer since it was made, so there is nothing to pay by hand. Check the refund at the provider. ";
};

// A number, null for "the read says there is none", or undefined for a response that
// did not carry the field at all - an older server. The difference is the whole point:
// null prices the decision in full, undefined names no amount at all.
const readMinor = (value: unknown): number | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : undefined;
};

// The settled figure lands a few milliseconds after the decision's own response: the route
// commits the decision, and the provider's confirmation is what writes the marker the panel
// prices from. A single re-read on the response therefore caught the order just before that
// write, priced the refund as unprovable, and never asked again - so the screen said the
// refund was recorded and, one line above, that it could not price it. This is the re-ask:
// a bounded handful of attempts, because the write is milliseconds away, and a resting
// state that says the figure is not in yet when the bound runs out.
const SETTLE_POLL = { attempts: 5, delayMs: 300 };

// What the screen says on a row the automatic pass still owns. The figure is settled by that pass
// within a day, or handed to a person if it cannot be, so the sentence promises the pass and the
// hand-over rather than a reload (row 4261). The words are chosen from the order's refund status,
// because that field is what every writer's guard reads: `pending` is the sweep's, `manual` and
// `manual_pending` are a person's, `refunded` is nobody's.
const SETTLE_PENDING_SENTENCE =
  "The payment provider has not confirmed the figure this refund settled at yet. The automatic pass settles it within a day, or hands it to a person if it cannot, and the figure appears here after that.";

// A close this build has no words for. Two writers close a case as settled today - the provider's
// own refund and a hand payout recorded here - and each has a sentence below. A third writer
// would have printed its `reason_code` token in the middle of the case log, which is a machine's
// name for a fact, printed at a person. The sentence claims only what the screen knows: a reason
// was recorded, and this build does not recognise it. It stays true whatever the writer meant.
const UNKNOWN_CLOSE_REASON =
  "The reason recorded for this close is not one this build recognises.";

// The route stores whatever reason string it is given (case-decision.ts writes
// `reasonCode` straight through), so there is no enumerated vocabulary to offer. The
// four reasons a case can be opened for are the only reason vocabulary this system
// has for one, so the form offers those and starts on the one the buyer gave.
// "There is nothing to refund" is three different facts, and they used to share one
// sentence. The screen split on the refundable remainder, but the fact that decides which
// sentence is true is the order's total: a zero-total order never had anything go back, and
// an order the screen was handed no usable total for cannot be spoken about at all. Keyed on
// the remainder, both of those printed the sentence that belongs to a fully refunded order,
// which is a claim about money this screen was in no position to make.
const NOTHING_TO_REFUND = {
  // No usable total on the page. The page hands over NaN for a total it cannot read, and
  // that includes null: `Number(null)` is 0, which used to arrive here as a total of zero
  // and print "nothing was charged" about an order nobody had priced. So an absent total
  // and a malformed one are the same fact here, and neither is a zero.
  unknown:
    "This screen was not given the order's total, so it cannot say whether anything is left to refund. The two closes that pay nobody are what it can record.",
  zero:
    "This order's total is zero, so nothing was charged and there is nothing for a refund to give back. The two closes that pay nobody are the decisions this screen can record.",
  refunded:
    "Nothing is left to refund on this order: everything the buyer paid has already gone back, so the two closes that pay nobody are the decisions this screen can record.",
  // The bank is holding the payment. Both of these are the same door shut for the same reason - a
  // refund would credit the buyer twice for money that is already going back - and the difference
  // between them is what the operator can tell the buyer, so they are two sentences and not one.
  disputed:
    "A chargeback is open on this payment, so a refund cannot be issued on it until the bank has decided. A refund now would credit the buyer twice, once from the bank and once from us. The two closes that pay nobody are the decisions this screen can record.",
  chargebackLost:
    "The bank has already taken this payment back on a chargeback, so there is nothing left for a refund to give. The two closes that pay nobody are the decisions this screen can record.",
} as const;

const CASE_REASONS = [
  { value: "not_received", label: "The order never arrived" },
  { value: "damaged", label: "It arrived damaged" },
  { value: "not_as_described", label: "It was not as described" },
  { value: "other", label: "Something else" },
] as const;

/**
 * Every write that addresses a case, through one function.
 *
 * This panel has two ids in scope and they are not interchangeable. The reads take the order id,
 * because `GET /order/api/cases/:orderId` resolves a case from the order. Every write addresses the
 * case itself: `clearRefundOwed` looks `:id` up directly in `order_cases` and answers "That case
 * does not exist." for anything else. The clear posted the order id, and that is the 404 this cut
 * fixes.
 *
 * The fix is not the corrected string. A corrected string is what a later refactor concatenates
 * (`"/order/api/cases/" + orderId + ...`) or hoists into a `const url`, and both shapes are
 * invisible to a case that reads call sites - the reviewer proved both pass a regex over the
 * component.
 *
 * What closes it is the row parameter: `Pick<CaseRow, "id">` makes the wrong id unrepresentable as
 * a bare string, so `caseWrite(orderId, ...)` does not compile, and every call site passes `row`,
 * which is only ever set from the case read. `CaseRow.id` is a branded `CaseId`, so the weaker
 * shape that used to compile - `caseWrite({ id: orderId }, "decision")`, an object literal whose
 * id is an order id - is a compile error now rather than something only an executed case caught.
 * This is also the only place in the panel that builds a case URL, and a raw `axiosInstance`
 * write anywhere else in the file is a red case in the spec.
 */
const caseWrite = (row: Pick<CaseRow, "id">, action: string, body: any = {}, options?: any) =>
  // A decision, a reopen and a settlement release money, so the server asks for a code
  // entered in the last fifteen minutes; the other actions here never do. withStepUp sends
  // the request as it is and only reacts to that one refusal, so wrapping the single place a
  // case action leaves the panel costs nothing on the actions that do not move money.
  withStepUp(stepUpPrompt, () =>
    // The third argument only when there is one: `post(url, body, undefined)` is a different
    // call from `post(url, body)` to every `toHaveBeenCalledWith` in the panel's specs, and
    // those assertions are correct statements about the request rather than things to loosen.
    options === undefined
      ? axiosInstance.post(`/order/api/cases/${row.id}/${action}`, body)
      : axiosInstance.post(`/order/api/cases/${row.id}/${action}`, body, options),
  );

/**
 * One builder for a case action's refusal.
 *
 * `caseRefusalCopy` is called here and nowhere else in this file, which is a rule a spec holds: two
 * call sites look like coverage of two and can build a sentence for an action that cannot raise it,
 * which is copy nobody reads. The reopen's refusal and the answer to the buyer's reopen request are
 * the same action to a reader - both are about a case that is decided - so they share the builder
 * and the code it turns into a token.
 */
const caseFailureText = (error: any, fallback: string) =>
  caseRefusalCopy(error?.response?.data?.message || fallback, error?.response?.data?.code, "reopen");

export default function CaseRefundPanel({
  orderId,
  orderRef,
  orderStatus,
  orderTotalMinor,
  orderRefundedMinor,
  paymentRefundStatus,
  paymentChargebackLostAt,
  orderLines,
  onOrderRefundFigures,
  paymentCaveat,
}: {
  orderId: string;
  orderRef: string;
  orderStatus?: string | null;
  /** What the order took, in minor units, from the order page's own read. */
  orderTotalMinor?: number | null;
  /** What a refund has already committed on it, in minor units, from the same read. */
  orderRefundedMinor?: number | null;
  /**
   * The order's refund status, from the same read. `disputed` is the state a chargeback leaves while
   * the bank is still deciding, and it is the one state in which this payment cannot be refunded.
   */
  paymentRefundStatus?: string | null;
  /**
   * When the bank decided a chargeback. The close clears the refund status in the same transaction, so
   * this timestamp is the field that separates a loss from a dispute still in flight - and a loss is
   * money the bank has already taken back.
   */
  paymentChargebackLostAt?: string | null;
  /**
   * The order's own lines, from the same read. A refunding decision names the lines it
   * gives back (`lineIds`), and the admin's read carries each line's id for exactly this.
   * A line's remaining cap is not here and is not computed here: it is what the buyer paid
   * less what earlier decisions on this order already allocated, which lives in the stored
   * decisions the route reads, and the route states the cap in its own refusal.
   */
  /**
   * The order's two refund figures as this panel's own read holds them, reported up so the header
   * above can print the same numbers this panel prints. The page-load read is correct at load and
   * never refreshed, so without this the header kept "None recorded on the order" over a panel
   * that had just recorded a refund - two halves of one screen arguing, on the surface where a
   * person decides whether to pay.
   */
  onOrderRefundFigures?: (figures: { committedMinor: number; settledMinor: number }) => void;
  /**
   * The server's own sentence for a refund the provider refused, or null when there is none.
   *
   * The page prints this line at the top of the order and the panel now prints it here too, because
   * this is the panel that prices the payout and offers "I paid this by hand". The line is composed
   * on the server (`operatorRefundCaveatOf`) and passed down rather than re-derived: a screen that
   * built its own would be a second vocabulary for one state, and the whole point of the sentence is
   * that it is the same wherever the money is about to move. Null and undefined both mean "nothing
   * to say" - a row that carries no refusal must render nothing, because a line under every panel is
   * a column and this is an exception.
   */
  paymentCaveat?: string | null;
  orderLines?: {
    id: string;
    productId?: string | null;
    title?: string | null;
    quantity?: number | null;
    price?: number | string | null;
  }[] | null;
}) {
  const [row, setRow] = useState<CaseRow | null>(null);
  const [events, setEvents] = useState<CaseEvent[]>([]);
  const [photos, setPhotos] = useState<{ url: string }[]>([]);
  const [settledMinor, setSettledMinor] = useState<number | null | undefined>(undefined);
  // The order's committed refund figure from the same read as `settledMinor`. `undefined` until a
  // read answers, null when the read answered without a figure.
  const [committedMinor, setCommittedMinor] = useState<number | null | undefined>(undefined);

  // One read feeds both halves of the screen. Every path that refreshes `settledMinor` refreshes
  // `committedMinor` from the same payload, and this reports the pair up so the header above prints
  // the figures this panel prints - rather than the page's read of the order at load, which no write
  // refreshes and which therefore said "None recorded on the order" under a panel saying the money
  // went back.
  useEffect(() => {
    if (committedMinor === undefined || settledMinor === undefined) return;
    onOrderRefundFigures?.({
      committedMinor: Math.max(0, Math.round(committedMinor ?? 0)),
      settledMinor: Math.max(0, Math.round(settledMinor ?? 0)),
    });
  }, [committedMinor, settledMinor, onOrderRefundFigures]);
  const [baseMinor, setBaseMinor] = useState<number | null | undefined>(undefined);
  const [settledAt, setSettledAt] = useState<string | null | undefined>(undefined);
  const [orderRefundStatus, setOrderRefundStatus] = useState<string | null>(null);
  // The ledger's own record of a hand payout, from the case read. Not inferred from the status:
  // three writers set `manual_settled` and two of them pay nobody (row 2617).
  // Three states, like the read: a hand payout, no hand payout, and a lookup that did not answer.
  // `undefined` is that third one, and it must not fall into the same arm as `false` - the card
  // above this panel prints a third word for it, and two words for one payout on one screen is the
  // disagreement this panel exists to stop (row 2617).
  const [handPayoutRecorded, setHandPayoutRecorded] = useState<boolean | undefined>(undefined);
  // The figure that answer carries, from the same read and the same aggregate behind it. Kept apart
  // from `settledSinceDecisionMinor` below, which is every settlement since the decision from any
  // source: this one is what a person paid, and only the ledger says it.
  const [handPayoutRecordedMinor, setHandPayoutRecordedMinor] = useState<number | undefined>(undefined);
  // The reference that payout was recorded with, from the same read. Held apart from the click's own
  // `recordedReference` below: that one answers a click that is still in memory, and this one answers
  // a row somebody reloaded.
  const [handPayoutReference, setHandPayoutReference] = useState<string | null | undefined>(undefined);
  const [handPayoutMemo, setHandPayoutMemo] = useState<HandPayoutMemoPayload | null>(null);
  // The figure the order records as still owed. It comes from the case route rather than from
  // the row, because the row is the case and this figure lives on the order. The clear control
  // is drawn from it, and its own two states are kept apart from the payout's: a clear that
  // failed must not look like a payout that failed.
  const [orderRefundOwedMinor, setOrderRefundOwedMinor] = useState<number | null | undefined>(undefined);
  const [clearingOwed, setClearingOwed] = useState(false);
  const [clearOwedFailure, setClearOwedFailure] = useState<string | null>(null);
  const [clearedOwedNote, setClearedOwedNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reference, setReference] = useState('');
  // The other answer to the question the settle control asks. Its own note, its own failure
  // and its own confirmation, so the two forms cannot clear each other's sentence and an
  // admin cannot send one form's words with the other's click.
  const [declaring, setDeclaring] = useState(false);
  const [noPayoutNote, setNoPayoutNote] = useState("");
  const [declaredNote, setDeclaredNote] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [posting, setPosting] = useState(false);
  const [recorded, setRecorded] = useState(false);
  // What this click recorded, held because the re-read cannot answer it. A hand payout
  // pays the decision LESS what the provider already returned, so on a row the provider had
  // partly settled the decision is not the figure that moved - and once the row reads
  // refunded the pricer answers `covered` and has no figure at all. The amount is known at
  // the click and nowhere afterwards, so it is kept here. A close that pays nobody records
  // the decision itself: that is the refund the case settled, and 0.00 under "Refund amount"
  // would say no refund happened.
  const [recordedMinor, setRecordedMinor] = useState<number | null>(null);
  // And the reference, for the same reason and with a sharper cost: it is the only thing tying
  // the ledger row to a bank statement, the route refuses a payout without one, and the field
  // it was typed into disappears with the form the moment the payout lands. The card then said
  // paid, with a figure, and nothing to check it against - the three things a person reconciles
  // (state, amount, reference) never on the screen together.
  const [recordedReference, setRecordedReference] = useState<string | null>(null);
  const [taken, setTaken] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Which action raised `failure`, because a refusal belongs to the action that raised it. The
  // sentence used to be drawn once at the foot of the panel, which is right in the reopen state -
  // it lands under "Yes, reopen the case" - and wrong in the close state, where that button is near
  // the top and the sentence sat about 500px below it, under the whole refund block, so an operator
  // who pressed close read the refusal past an unrelated action. One shared position cannot be
  // right for two actions in different places, so the position is per action and the wording is
  // untouched.
  const [failureFor, setFailureFor] = useState<FailureSource | null>(null);
  // The server's sentence when a chargeback stands between this payout and the
  // money. It has to arrive before the click: the panel instructs a person to send
  // real money, and a refusal at the record step is one step too late.
  const [blocked, setBlocked] = useState<string | null>(null);
  // One pair of setters, so a refusal cannot be raised without saying which action raised it: a
  // `setFailure` that forgot the source would draw nothing at all, which is worse than the defect
  // this cut fixes.
  const raiseFailure = (source: FailureSource, text: string) => {
    setFailure(text);
    setFailureFor(source);
  };
  const clearFailure = () => {
    setFailure(null);
    setFailureFor(null);
  };
  // The refusal, drawn in the block that raised it. Same sentence, same colour, same role: only the
  // position moved.
  const refusalIn = (source: FailureSource) =>
    failure && failureFor === source ? (
      <p className="text-sm text-red-400 mt-3" role="alert">
        <RefusalText text={failure} />
      </p>
    ) : null;
  // Every member of the union gets a placement, and the type is what says so: an object typed
  // `Record<FailureSource, React.ReactNode>` cannot be written without one entry per member, so a
  // seventh action added to the union breaks the build here rather than raising a refusal that is
  // drawn nowhere. Before this, each block called `refusalIn("close")` and the compiler had no
  // opinion about the member nobody had placed - the refusal would have compiled, set its state and
  // appeared on no screen, which is the defect this panel was rebuilt to fix one action at a time.
  const refusals: Record<FailureSource, React.ReactNode> = {
    close: refusalIn("close"),
    part: refusalIn("part"),
    refund: refusalIn("refund"),
    settle: refusalIn("settle"),
    reopen: refusalIn("reopen"),
    declare: refusalIn("declare"),
  };
  // What the route actually did. It has three ok outcomes: a hand payout recorded,
  // and two closures where nothing was paid because the money had already gone
  // back. One sentence for all three told an admin the payout was recorded when it
  // was not - and told them the buyer had been told, which nothing does.
  const [settledNote, setSettledNote] = useState<string | null>(null);
  // Row 1302: the two closes that pay nobody, and what the last one did. `closing`
  // is the outcome being confirmed, never a boolean, because the two outcomes carry
  // different sentences and one of them is about money.
  const [closing, setClosing] = useState<"no_refund" | "replacement" | null>(null);
  // The refund of the buyer's money. `refunding` is the confirmation step, never a
  // boolean: the sentence under it names an amount, and an amount is not a flag.
  const [refunding, setRefunding] = useState(false);
  const [refundReason, setRefundReason] = useState<string | null>(null);
  const [refundNote, setRefundNote] = useState<string | null>(null);
  // The re-ask after a refund decision: asking, and the bound having run out with no
  // figure. They are two different words on the money cell, and neither is "Not on record",
  // which is a row this screen cannot ever price rather than one it has not priced yet.
  const [figurePending, setFigurePending] = useState(false);
  const [figureExpired, setFigureExpired] = useState(false);
  // The lines a refund gives back, and the amount for them. Two inputs, because the route
  // takes both: `partial_refund` refuses a decision that names no line (`lines_required`)
  // and one with no positive amount (`amount_not_positive`), so the form refuses those two
  // states before the click rather than after it. The ceiling is the route's: it caps the
  // amount at what the named lines have left and says the figure in its refusal
  // (`amount_above_lines`, capMinor). Nothing here recomputes that bound.
  const [pickedLines, setPickedLines] = useState<string[]>([]);
  const [partAmount, setPartAmount] = useState("");
  const [refundingPart, setRefundingPart] = useState(false);
  const [partNote, setPartNote] = useState<string | null>(null);
  const [closeNote, setCloseNote] = useState<string | null>(null);
  // Commit 2: the reopen control. `reopen` is the server's answer before any click;
  // the sentence for a refusal is the route's own, never composed here.
  const [reopen, setReopen] = useState<ReopenState>(null);
  const [reopening, setReopening] = useState(false);
  const [reopenNote, setReopenNote] = useState<string | null>(null);
  // The buyer's one request to look at this decided case again, and what the operator is writing to
  // refuse it. The reopen control above is the accept: agreeing with the buyer is the reopen this
  // case already offers, and that route marks the request accepted in its own transaction.
  const [reopenRequest, setReopenRequest] = useState<any>(null);
  const [reopenRefusal, setReopenRefusal] = useState("");
  // Set when the re-read after a payout fails. The payout landed, so the note below is
  // certainly true, but the reopen block above it is the answer the server gave before
  // the write - and a screen that does not know the state must not state it.
  const [refreshFailed, setRefreshFailed] = useState(false);
  // Row 1395: the read is on every order-page view, and its failures are not one thing.
  // A 404 means this order has no case and the panel is correctly empty; a 429 means the
  // read was refused; anything else means it did not happen. Only the first is silence -
  // the old catch drew nothing for all three, so a starved or broken read looked exactly
  // like an order with no case.
  const [readFailure, setReadFailure] = useState<"throttled" | "failed" | null>(null);
  const [orderStamp, setOrderStamp] = useState<{
    status?: string | null;
    reconciliationKind?: string | null;
    needsReconciliationAt?: string | null;
  } | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const res = await axiosInstance.get(`/order/api/cases/${orderId}`);
        if (live) {
          setRow(caseRowOf(res?.data?.case));
          setEvents(Array.isArray(res?.data?.events) ? res.data.events : []);
          setPhotos(Array.isArray(res?.data?.photos) ? res.data.photos : []);
          setBlocked(res?.data?.handPayoutBlocked ?? null);
          setReopen(res?.data?.reopen ?? null);
          setReopenRequest(res?.data?.reopenRequest ?? null);
          setSettledMinor(readMinor(res?.data?.refundSettledMinor));
          setCommittedMinor(readMinor(res?.data?.orderRefundedMinor));
          setBaseMinor(readMinor(res?.data?.refundSettledBaseMinor));
          setSettledAt(res?.data?.refundSettledAt ?? null);
          setOrderRefundStatus(res?.data?.orderRefundStatus ?? null);
          setHandPayoutRecorded(handPayoutAnswerIn(res?.data));
        setHandPayoutRecordedMinor(handPayoutMinorIn(res?.data));
        setHandPayoutReference(handPayoutReferenceIn(res?.data));
          setHandPayoutMemo(handPayoutMemoIn(res?.data));
          setOrderRefundOwedMinor(readMinor(res?.data?.orderRefundOwedMinor));
        }
      } catch (err: any) {
        if (!live) return;
        const status = err?.response?.status;
        setRow(null);
        // 404: no case on this order. Silence is the correct answer, and the panel is
        // empty for the same reason a case with nothing to do is.
        // 429: the read was refused, so this screen does not know whether a case exists.
        // Anything else: the read failed, which is also not "no case".
        setReadFailure(status === 404 ? null : status === 429 ? "throttled" : "failed");
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [orderId]);

  if (loading) return null;
  // The read did not happen. Saying so is the whole point: an empty panel here would tell
  // an admin there is no case to decide when nobody looked.
  if (readFailure) {
    return (
      <div className="mt-6 rounded-xl bg-gray-800 p-5 text-sm text-gray-300 ring-1 ring-gray-700">
        {readFailure === "throttled"
          ? "This order's case could not be read: too many case reads from this account in the last hour. That is not the same as there being no case on this order - the read will answer again once that hour rolls over."
          : "This order's case could not be read. That is not the same as there being no case on this order, so nothing here says whether one exists."}
      </div>
    );
  }
  if (!row) return null;

  // No decision on this case yet. The two closes below are the outcomes that move no
  // money and they are the route's own; a refund of the buyer's money is a different
  // decision, with an amount and lines, and it is not recorded from this screen.
  const undecided = !row.decidedAt;
  const closedWithoutMoney = row.decisionOutcome === "no_refund" || row.decisionOutcome === "replacement";
  // The refund of the buyer's money is offered only on a case the route will decide:
  // open or waiting on the seller, and no decision written. A decided case has reopen
  // instead, and a decision here would be a button that always refuses.
  const refundableCase = isUndecidedCase({ status: row.status, decidedAt: row.decidedAt });
  // What the route would refund: the order's total less what it has already given
  // back. Both numbers come from the order page's own read of the order, and the
  // server is the bound that matters - it refuses an amount above what is left and
  // states that figure in its refusal (case-decision.ts, validateDecision). Nothing
  // here re-implements the cap: this is the same arithmetic on the same two inputs,
  // printed so a person sees the figure before the click.
  // A total this screen can price from. `Number.isFinite` rather than `=== null`: the page
  // hands over NaN for a total it cannot read, so an absent or unparsable one arrives as NaN,
  // and NaN is a read this screen cannot price - not a total of zero, and not a remainder of
  // zero either. Both of those used to fall through to the sentence that says the buyer's
  // money has already gone back.
  const totalMinor =
    typeof orderTotalMinor === "number" && Number.isFinite(orderTotalMinor)
      ? Math.round(orderTotalMinor)
      : null;
  // A chargeback is money in the bank's hands, so nothing on this payment is refundable. While the
  // dispute is open a refund would credit the buyer twice - once from the bank, once from us - and
  // after a loss the money has already gone back. The route refuses both on submit (case-rules.ts,
  // case-decision.ts, order-refund-record.ts); this is the screen not offering a control that cannot
  // work, with the reason in the operator's words rather than a refusal after the click.
  const chargebackLost = Boolean(paymentChargebackLostAt);
  const disputeOpen =
    !chargebackLost && String(paymentRefundStatus ?? "").toLowerCase() === "disputed";
  const paymentUnderChargeback = chargebackLost || disputeOpen;
  const alreadyBackMinor = paymentUnderChargeback
    ? (totalMinor ?? 0)
    : typeof committedMinor === "number" && Number.isFinite(committedMinor)
      ? Math.max(0, Math.round(committedMinor))
      : typeof orderRefundedMinor === "number" && Number.isFinite(orderRefundedMinor)
        ? Math.max(0, Math.round(orderRefundedMinor))
        : 0;
  const refundableMinor = totalMinor === null ? null : Math.max(0, totalMinor - alreadyBackMinor);
  const refundable = refundableMinor === null ? null : formatEgp(refundableMinor / 100);
  const refundOffered =
    refundableCase && refundableMinor !== null && refundableMinor > 0;
  // Which fact holds, if any. Null means there is money left to give back and the form is the answer
  // instead - and that is the only gate: the chargeback is not a second condition beside the figure,
  // it is the reason the figure is zero, so one mutation (making the figure ignore it) reopens the
  // door and a case catches it. Two conditions would have made each of them unobservable.
  const chargebackReason: keyof typeof NOTHING_TO_REFUND | null = paymentUnderChargeback
    ? chargebackLost
      ? "chargebackLost"
      : "disputed"
    : null;
  const nothingToRefund: keyof typeof NOTHING_TO_REFUND | null =
    refundableMinor === null
      ? "unknown"
      : refundableMinor > 0
        ? null
        : (chargebackReason ?? (totalMinor === 0 ? "zero" : "refunded"));
  const nothingToRefundSentence = nothingToRefund === null ? null : NOTHING_TO_REFUND[nothingToRefund];
  // The lines the order page handed down. A row without an id cannot be named to the
  // route, so it is not offered: an unticked box the server would refuse as `unknown_line`
  // is worse than a line that is simply not in the picker.
  const lines = (Array.isArray(orderLines) ? orderLines : []).filter(
    (line): line is { id: string; productId?: string | null; title?: string | null; quantity?: number | null; price?: number | string | null } =>
      Boolean(line && typeof line.id === "string" && line.id)
  );
  const partMinor = toMinorUnits(partAmount);
  const partReady = pickedLines.length > 0 && partMinor !== null && partMinor > 0;
  const partFigure = partMinor !== null && partMinor > 0 ? formatEgp(partMinor / 100) : null;
  // What the confirmation names. The figure says how much; the last screen before the money
  // also has to say what, because the admin is the only one who can still catch a wrong pick.
  // One line names the item; several name the first and count the rest.
  const pickedTitles = lines
    .filter((line) => pickedLines.includes(line.id))
    .map((line) => (line.title || "").trim())
    .filter(Boolean);
  const partScope =
    pickedLines.length === 0
      ? ""
      : pickedTitles.length === 0
        ? "for the lines you picked"
        : pickedLines.length === 1
          ? `for the ${pickedTitles[0]}`
          : pickedLines.length === 2
            ? `for the ${pickedTitles[0]} and one more line`
            : `for the ${pickedTitles[0]} and ${pickedLines.length - 1} more lines`;

  const decisionMinor = Math.max(0, Math.round(Number(row.decisionAmountMinor ?? 0)));
  // Priced by the same function the settle route prices with, so the figure on screen
  // and the figure in the ledger cannot drift apart (row 1300). Beyond the two numbers
  // it needs to know WHEN the money moved - the case's decidedAt and the order's last
  // settle stamp - because a row written before the base existed cannot say which of
  // the two shapes it is, and those two stamps can.
  const price: CaseHandRefundPrice | null =
    settledMinor === undefined
      ? null
      : caseHandRefundPrice({
          // The ORDER's refund status, not the case's. The case on a hand payout is
          // `manual_pending` and never `refunded`, so handing the function the case's word
          // kept its completed-refund arm (status refunded and no base recorded) from ever
          // firing here: every no-base row fell to the refusal below it, and a row that owed
          // 100.00 EGP read "Unprovable" under a sentence saying the money was already back.
          // The settle route prices from the order for the same reason (case-decision.ts:870),
          // so this is the same input the ledger gets, not a second reading of the row.
          status: orderRefundStatus,
          decisionMinor,
          settledMinor,
          settledBaseMinor: baseMinor,
          settledAt,
          decidedAt: row.decidedAt,
        });
  const payableMinor = price?.kind === "owed" ? price.owedMinor : null;
  // Four states name no figure and they mean different things: the provider already
  // returned the decision, no refund was agreed at all, this screen could not read what
  // went back, or the row is old enough that what settled after the decision cannot be
  // recovered. The first two are "nothing to pay"; the last two are "check before you
  // pay anything", and the route refuses on those two as well.
  const noFigure: "covered" | "no_decision" | "unreadable" | "unprovable" | null =
    payableMinor !== null
      ? null
      : price === null
        ? "unreadable"
        : price.kind === "no_decision"
          ? "no_decision"
          : price.kind === "unprovable"
            ? "unprovable"
            : "covered";
  const amount = payableMinor === null ? null : formatEgp(payableMinor / 100);
  // Both arms that name no record print the same words, so they take the same style: a
  // big amber cell is the slot for a figure, and two rows with identical text must not
  // differ in colour, which would be the distinction this screen just stopped naming.
  const amountNotRecorded =
    !undecided && !recorded && !taken && (noFigure === "unprovable" || noFigure === "unreadable");
  // What the provider returned on a row it has already covered. The covered sentence said
  // "the whole of this decision", which is true of a 450 marker against a 300 decision and
  // hides the 150 that went back beyond it: a person reading the panel cannot see that the
  // money went back over. The figure the function already carries is what says so.
  const coveredMinor = price?.kind === "covered" ? price.settledSinceDecisionMinor : null;
  const waiting = row.refundStatus === "manual_pending" && !recorded && !taken && !blocked;
  // Nobody read the provider, so this row is not a hand payout waiting to be paid: the settle
  // route refuses it, and the panel must not offer what the route refuses. `unverified` is the
  // state the decision records for a manual answer that left the provider's money unknown.
  const unconfirmed = String(row.refundStatus ?? "").trim() === "unverified" && !recorded && !taken && !blocked;
  // Whether a person paid this by hand, from the case read's own record of the settle route's
  // `cod_settlement` debit - a positive fact, not one inferred from the status. `recorded` and
  // `taken` are both false on a reload of a case settled yesterday, which is the ordinary way an
  // admin opens it, so the covered arm printed "No hand payout" under a card whose own log line said
  // a hand payout had been recorded on that order (row 2617).
  //
  // The status cannot stand in for it: three writers set `manual_settled` and two of them pay
  // nobody - the lost-chargeback close and the provider-paid close - so a status-based signal put a
  // hand-payout claim on rows where no hand paid anything.
  // A case that settled with no payout behind it is not a hand payout, whatever its status says.
  // On the lost-chargeback close the order's own status is cleared to null, so the state word fell
  // back to the case's `manual_settled` and the card said "Refund paid by hand" in the cell and
  // quoted it in the sentence above - over a log line two rows below saying it was not paid by
  // hand. The money is back either way, which is what that word is for.
  // The ledger decides who paid. A person paid by hand, so that is what the card says about the money
  // whatever the order reads, and a settled case with no ledger row says the money is back without
  // claiming who sent it.
  //
  // Three paths read the same flag, and the rule holds on all three: the decided rows (the cell and
  // the sentence above it), the waiting rows, which consult it before they name a payer, and both
  // re-reads, so a payout recorded from this screen is named the way the ledger names it rather than
  // the way the order's word would. The one place the flag does not reach is a row whose price names
  // no payer at all - "cannot be priced", "no refund agreed", "not payable by hand" - because there
  // the question is what is owed, not who sent it.
  // The payer first, then the three answers: the ledger recorded one, it recorded none, or it did not
  // answer. The rule lives in `order-refund-state.ts` beside the card's, so the two surfaces cannot
  // hold two copies of it and a test can ask each reader what it says (row 2651).
  // How much of this decision has come back, and whether that is part of it.
  //
  // The settle route takes an amount, so a payout can be smaller than the decision and the remainder
  // stays owed. That row carries money that came back AND an outstanding figure at once, which a
  // whole-or-nothing payout could not: the waiting arms could say "not paid out yet" without
  // contradicting the ledger, and on this row they did - the card read "Amount to pay the buyer
  // 50.00 EGP" beside "Refund paid by hand" over a sentence saying the refund "has not been paid out
  // yet", about money that had come back.
  //
  // The figure is the decision less what is still owed, which by identity is the order's marker less
  // the base it stood at when the decision wrote its cap - everything that settled since the
  // decision, from the provider, from a person, or from both. So neither the sentence nor the word
  // may call it a hand payment: it is every settlement since the decision, and a row where the
  // provider returned 20.00 and a person paid 30.00 has 50.00 here.
  //
  // What names the payer is the ledger's own figure beside it - `handPayoutRecordedMinor`, from the
  // same aggregate as `handPayoutRecorded`. When the read answered it the sentence names what a
  // person paid and keeps this total as the total; when it did not, the sentence falls back to the
  // unnamed form rather than printing a figure nobody measured. The word above is unchanged: it
  // reads the answer, not the figure.
  const settledSinceDecisionMinor =
    payableMinor !== null ? Math.max(0, decisionMinor - payableMinor) : 0;
  // Only on a waiting row. A decided case's state cell describes the case's own refund state, and the
  // money that came back is what the figure cell prints there; the partial word is about a row that
  // still owes a person's payout.
  const partlySettled = waiting && payableMinor !== null && settledSinceDecisionMinor > 0;
  // The partly-settled sentence, built here so the two shapes stay one string each rather than a
  // nested ternary in the JSX. The hand figure is named only when the read answered it: the two
  // facts this screen always has are how much of the decision is back and how much is owed.
  const partlySettledSentence =
    payableMinor === null
      ? ""
      : handPayoutRecordedMinor !== undefined
        ? `This order's refund was decided by hand, and part of it has come back: a person is recorded as having paid ${formatEgp(
            handPayoutRecordedMinor / 100,
          )} of this decision by hand, ${formatEgp(settledSinceDecisionMinor / 100)} of it is recorded as returned in all, and ${formatEgp(
            payableMinor / 100,
          )} is still owed. The money moves outside this dashboard: pay the buyer the rest, then record it here.`
        : `This order's refund was decided by hand, and part of it has come back: ${formatEgp(
            settledSinceDecisionMinor / 100,
          )} of this decision is recorded as returned, and ${formatEgp(
            payableMinor / 100,
          )} is still owed. The money moves outside this dashboard: pay the buyer the rest, then record it here.`;
  // A ledger row with nothing settled since the decision: a person is on record as having paid this
  // case, and none of this decision's money has come back. "Refund paid by hand" would claim the
  // decision went back when the marker says none of it did, so the cell names the mechanism instead.
  const payerButNothingSettled =
    waiting && payableMinor !== null && settledSinceDecisionMinor === 0 && decisionMinor > 0;
  const settledWord = (status?: string | null): string =>
    casePanelRefundWord(status, handPayoutRecorded, partlySettled);
  // A row this screen cannot price still has one exit on this screen: when the order reads
  // "refunded" the settle route closes the case without a figure (case-decision.ts, the
  // refunded branch, which runs before it prices anything and answers
  // closedWithoutPayout = "provider_refund" when the platform wrote no cod_settlement
  // debit for this order). Without that status the route refuses, so no click is offered
  // and the sentence says what is missing.
  //
  // Row 1326: the exit is the same one in all four states that name no figure. It used to
  // be offered in `unprovable` only, so a case the provider had covered, one with no
  // refund agreed, and one this screen could not read all sat with nothing to press and a
  // sentence saying the case still needed closing - a promise with no control behind it.
  // A refund that already moved leaves the case with nothing left to decide, so the close
  // is offered wherever the order says the money is back, and only there.
  const closeOnly = waiting && noFigure !== null && orderRefundStatus === "refunded";

  // Row 1442, the panel's half, and only that: the button that records the payout does not
  // open on a row that owes money until the reference the route requires has something in
  // it. The route refuses a settlement of money with no reference
  // (case-decision.ts, `payoutMinor > 0 && !reference`), and the refund queue's own form
  // already blocks on the same rule; this panel is the one standing in front of the money,
  // so it blocks too rather than taking the round trip and coming back refused.
  //
  // The condition is the route's, not a second reading of it: money is paid only on the
  // hand-payout arm, and only when something is still owed. A close that pays nobody and a
  // row whose owed part has come to zero both settle without a reference, so neither is
  // blocked here.
  const payoutMinor = closeOnly ? 0 : payableMinor;
  const referenceRequired = payoutMinor !== null && payoutMinor > 0;
  const referenceMissing = referenceRequired && !reference.trim();

  // Withdraw the figure this order records as still owed.
  //
  // The route decides whether it may, and this screen does not repeat the rule: a live refund
  // prices from the cap, so clearing it there would leave the order claiming its whole remaining
  // total, and the route refuses with a sentence that names both figures. A second, weaker copy of
  // that predicate on the screen is how a button comes to disagree with the server behind it, so
  // the control is drawn whenever a figure is recorded and the route's own refusal is what a
  // person reads when it says no.
  const clearRecordedOwed = async () => {
    setPosting(true);
    setClearOwedFailure(null);
    setClearedOwedNote(null);
    try {
      // Through `caseWrite`, like every other write in this panel: the reads above pass `orderId`
      // because the read route resolves a case from an order, and every write addresses the case
      // itself. This one posted the order id and got "That case does not exist." from the route.
      const res = await caseWrite(row, "clear-refund-owed", {}, { requestOptions: { quiet: true } });
      setClearingOwed(false);
      setOrderRefundOwedMinor(null);
      const cleared = Number(res?.data?.clearedMinor ?? 0);
      setClearedOwedNote(
        cleared > 0
          ? `The ${formatEgp(cleared / 100)} this order recorded as still owed was cleared. The order records no amount owed now, which is not the same statement as owing nothing.`
          : "The recorded amount was cleared. The order records no amount owed now.",
      );
    } catch (err: any) {
      // The route's sentence is kept: it names the recorded figure and the figure the order
      // would claim without it, and a generic failure would throw away the only thing on the
      // screen that tells an operator what to do next.
      setClearOwedFailure(
        err?.response?.data?.message ||
          "The amount was not cleared. Nothing was changed; reload and try again.",
      );
    } finally {
      setPosting(false);
    }
  };

  // A decided payout nobody recorded. This is the answer a reopen waits on
  // (reopenRefusalOf, CASE_PAYOUT_UNRECORDED), and it moves no money: the case stays
  // decided, the reservation stays where the decision put it, and the sweep asks again in a
  // day because the declaration is older than its clock.
  const declareNoPayout = async () => {
    setPosting(true);
    clearFailure();
    try {
      await caseWrite(row, "payout-not-recorded", { note: noPayoutNote.trim() });
      setDeclaring(false);
      setDeclaredNote(
        "Recorded: no payout was found for this decision. The case stays decided and nothing was paid or cancelled. If nothing is recorded within a day, the question comes back.",
      );
    } catch (err: any) {
      // The route's own sentence is kept: it says whether the row moved underneath this
      // screen or the note was too short, and those need different next steps.
      raiseFailure(
        "declare",
        err?.response?.data?.message ||
          "The declaration was not recorded. Nothing was changed; reload and try again.",
      );
    } finally {
      setPosting(false);
    }
  };

  const settle = async () => {
    setPosting(true);
    clearFailure();
    try {
      const res = await caseWrite(row, "settle-refund", {
        reference: reference.trim() ? reference.trim() : null,
      });
      const closed = res?.data?.closedWithoutPayout;
      setSettledNote(
        closed === "chargeback"
          ? "Recorded. The bank returned this payment to the buyer through a chargeback, so the case was closed as settled and nothing was paid by hand. This screen does not notify the buyer."
          : closed === "hand_payout_recorded"
          ? "Recorded. A hand payout was already recorded on this order, so the case was closed as settled and nothing was paid a second time. This screen does not notify the buyer."
          : closed === "provider_refund"
            ? "Recorded. The payment provider had already paid this refund, so the case was closed as settled and nothing was paid by hand. This screen does not notify the buyer."
            : "Recorded. The ledger row and the case are written. This screen does not notify the buyer."
      );
      // Any answer that closes the case without paying tells this screen the same thing:
      // the money did not move here. The figure the case settled for is the decision, and
      // the reference typed for a transfer that never happened is not printed as one. The
      // closeOnly arm was the only one read that way, so a payable row the route closed
      // (a hand payout already recorded, a chargeback, the provider's own refund) printed
      // "Reference: TRX-..." beside a sentence saying nothing was paid.
      const noPayout = closeOnly || Boolean(closed);
      setRecordedMinor(noPayout ? decisionMinor : payableMinor);
      setRecordedReference(noPayout ? null : reference.trim() || null);
      setRecorded(true);
      setConfirming(false);
      // The other two controls re-read the case after they land, and this one did
      // not: the reopen block and the blocked sentence kept the answer the server
      // gave before the money was recorded, so a case whose reopen became available
      // when the payout closed it still read "Cannot be reopened". Guarded on its
      // own, because the write has already landed by the time this runs - a refresh
      // that fails must not be reported as a payout that was not recorded.
      try {
        const fresh = await axiosInstance.get(`/order/api/cases/${orderId}`);
        setRow(caseRowOf(fresh?.data?.case) ?? row);
        setBlocked(fresh?.data?.handPayoutBlocked ?? null);
        setReopen(fresh?.data?.reopen ?? null);
        setSettledMinor(readMinor(fresh?.data?.refundSettledMinor));
        setCommittedMinor(readMinor(fresh?.data?.orderRefundedMinor));
        setBaseMinor(readMinor(fresh?.data?.refundSettledBaseMinor));
        setSettledAt(fresh?.data?.refundSettledAt ?? null);
        setOrderRefundStatus(fresh?.data?.orderRefundStatus ?? null);
        // The ledger's answer travels with the re-read too. It was only ever taken from the first
        // read, so after this screen recorded a payout the cell still had the flag false and printed
        // the order's word rather than the ledger's on the very path that just wrote the row.
        setHandPayoutRecorded(handPayoutAnswerIn(fresh?.data));
        setHandPayoutRecordedMinor(handPayoutMinorIn(fresh?.data));
        setHandPayoutReference(handPayoutReferenceIn(fresh?.data));
        setHandPayoutMemo(handPayoutMemoIn(fresh?.data));
        setOrderRefundOwedMinor(readMinor(fresh?.data?.orderRefundOwedMinor));
      } catch {
        // The payout is recorded either way; this only refreshes what the screen reads next.
        setRefreshFailed(true);
      }
    } catch (err: any) {
      const status = err?.response?.status;
      const message = err?.response?.data?.message;
      const reason = err?.response?.data?.details?.reason;
      // One 409 means someone else got there first: two admins can have this page
      // open, and the case route decides who is first. The others are the route's
      // own refusals, and each has its own sentence. Reading every 409 as "someone
      // else settled this" told the admin a false thing and hid the reason - a
      // chargeback that already took the payment back read as a race, so the panel
      // invited nobody to look at the money.
      if (status === 409 && reason === "already_settled") {
        setTaken(true);
        setConfirming(false);
      } else {
        raiseFailure("settle", message || 'The payout was not recorded. Nothing more was written; try again.');
      }
    } finally {
      setPosting(false);
    }
  };

  // Row 1302. The route existed and nothing on any screen called it, so a case that
  // could not be paid by hand was a dead end. After either close the panel re-reads
  // the case and the order's stamp: a control that changes something and then looks
  // the same as before is how a person presses twice.
  const closeCase = async (outcome: "no_refund" | "replacement") => {
    setPosting(true);
    clearFailure();
    setCloseNote(null);
    try {
      await caseWrite(row, "decision", { outcome });
      const res = await axiosInstance.get(`/order/api/cases/${orderId}`);
      setRow(caseRowOf(res?.data?.case) ?? row);
      setOrderStamp(res?.data?.orderStamp ?? null);
      setCloseNote(
        outcome === "no_refund"
          ? "Closed with no refund. The case is decided and no money was sent to the buyer."
          : "Closed as a replacement. The case is decided and no money was sent to the buyer."
      );
      setClosing(null);
    } catch (err: any) {
      // No refusal sentence here: the close path does not read the shop's balance, so
      // WALLET_FIGURES_UNREADABLE cannot arrive on it. A guard that cannot fire but would explain the
      // wrong screen if it did reads in a diff as coverage; it goes back in with the case that
      // proves close can reach it.
      raiseFailure(
        "close",
        err?.response?.data?.message ||
          "The case was not closed. Nothing was decided; the reason is above if the server gave one."
      );
    } finally {
      setPosting(false);
    }
  };

  // The other answer to the buyer's request. The route is the only thing that writes it, and it
  // answers the admin's own sentence when the request was already answered by somebody else.
  const refuseReopenRequest = async () => {
    const reason = reopenRefusal.trim();
    if (!reason || posting) return;
    setPosting(true);
    clearFailure();
    try {
      // Through the panel's one exit point, so the step-up wrapper and the request shape are the
      // ones every other case action uses.
      await caseWrite(row, "reopen-request/refuse", { reason });
      setReopenRefusal("");
      const fresh = await axiosInstance.get(`/order/api/cases/${orderId}`);
      setReopenRequest(fresh?.data?.reopenRequest ?? null);
      setEvents(Array.isArray(fresh?.data?.events) ? fresh.data.events : []);
    } catch (error: any) {
      raiseFailure(
        "reopen",
        // The sentence lives in the operator copy module, beside the cancel's, because an
        // unreached refusal has no server answer to quote and must not promise that nothing
        // changed - the refusal may have landed and the answer been lost.
        caseFailureText(error, OPERATOR_REOPEN_REFUSAL_UNREACHED)
      );
    } finally {
      setPosting(false);
    }
  };

  // Commit 2. Reopen goes on the decided case, not into a second flow. After it the
  // panel re-reads the case and says what it did, including whether the order now
  // carries a reconciliation stamp, because a control that changes something and then
  // looks the same is how a person presses twice.
  const reopenCase = async () => {
    setPosting(true);
    clearFailure();
    setReopenNote(null);
    try {
      await caseWrite(row, "reopen");
      const res = await axiosInstance.get(`/order/api/cases/${orderId}`);
      const next = caseRowOf(res?.data?.case) ?? row;
      const stamp = res?.data?.orderStamp ?? null;
      setRow(next);
      setReopen(res?.data?.reopen ?? null);
      setOrderStamp(stamp);
      setBlocked(res?.data?.handPayoutBlocked ?? null);
      setReopenNote(
        `Reopened. The case is now ${String(next?.status ?? "open").replace(/_/g, " ")}. The order is ${String(
          stamp?.status ?? "unchanged"
        ).replace(/_/g, " ")} and ${
          stamp?.needsReconciliationAt ? "still carries a reconciliation stamp" : "carries no reconciliation stamp"
        }.`
      );
      setReopening(false);
    } catch (err: any) {
      raiseFailure(
        "reopen",
        caseFailureText(err, "The case was not reopened. Nothing was changed; reload the page and try again.")
      );
    } finally {
      setPosting(false);
    }
  };

  // The case state, which has to agree with the amount cell: a card that says
  // Priced from a payload rather than from state, so "is it priced yet" is the same
  // question the cell above asks and cannot drift from it.
  const priceOfPayload = (caseRow: any, data: any): CaseHandRefundPrice | null => {
    const settled = readMinor(data?.refundSettledMinor);
    if (settled === undefined) return null;
    return caseHandRefundPrice({
      // Same field the amount cell prices from, read off the payload rather than state, so a
      // re-read prices the row it just fetched and not the one on screen.
      status: data?.orderRefundStatus ?? null,
      decisionMinor: Math.max(0, Math.round(Number(caseRow?.decisionAmountMinor ?? 0))),
      settledMinor: settled,
      settledBaseMinor: readMinor(data?.refundSettledBaseMinor),
      settledAt: data?.refundSettledAt ?? null,
      decidedAt: caseRow?.decidedAt ?? null,
    });
  };

  // Which of the two unprovable shapes this payload is, for a caller that has to decide
  // whether asking again can help. caseHandRefundPrice refuses both with one word, and
  // widening a predicate the settle route also refuses on, to carry a sentence only this
  // screen reads, would change a money contract to serve a label. So the caller tests the
  // same two facts the predicate tests:
  //
  //   "permanent" - the order reads refunded with nothing settled behind it. No current
  //   writer produces that shape: every write of the status pairs it with the marker now
  //   (orders.ts:1282, 1333 and 1445 and shared.ts:462 spread `refunded ?
  //   settledRefundRecord(order) : refundRecord(...)`, and the promotion at orders.ts:2783
  //   writes the marker through settledMarkerFor in the same write as the status). It
  //   survives only on rows written before the two were paired, and a case can still be
  //   open on one, so this screen has to answer for it. Nothing is being written, the
  //   figure does not exist, and a reload will not produce it.
  //   "transient" - no base recorded and a settle stamp newer than the decision. The figure
  //   this screen prices from is being written, so another read can price it.
  const unprovableReasonOf = (caseRow: any, data: any): "permanent" | "transient" | null => {
    if (priceOfPayload(caseRow, data)?.kind !== "unprovable") return null;
    const settled = readMinor(data?.refundSettledMinor);
    // The order's status, because that is the one the price above was given. Classifying on
    // the case's word sent the permanent shape (a refunded order with no marker behind it)
    // down the transient path, where it asked again and then said the figure was not in yet.
    if (data?.orderRefundStatus === "refunded" && settled === 0) return "permanent";
    return "transient";
  };

  // After a refund decision: re-read, and if the figure has not landed yet, ask again a
  // bounded number of times. The marker is written milliseconds after the decision, so
  // this closes the gap without a spinner that can never end, and the bound is what keeps
  // a row that will never price from spinning: it stops and says so. A row that can never
  // be priced at all stops at the first read and keeps its own word.
  const reReadUntilPriced = async (): Promise<{ caseRow: any; priced: boolean }> => {
    setFigurePending(true);
    setFigureExpired(false);
    let caseRow: any = row;
    let priced = false;
    let permanent = false;
    try {
      for (let attempt = 0; attempt < SETTLE_POLL.attempts; attempt += 1) {
        const res = await axiosInstance.get(`/order/api/cases/${orderId}`);
        const data = res?.data ?? {};
        caseRow = caseRowOf(data.case) ?? caseRow;
        setRow(caseRow);
        setOrderStamp(data.orderStamp ?? null);
        setOrderRefundStatus(data.orderRefundStatus ?? null);
        setHandPayoutRecorded(handPayoutAnswerIn(data));
        setHandPayoutRecordedMinor(handPayoutMinorIn(data));
        setHandPayoutReference(handPayoutReferenceIn(data));
        setHandPayoutMemo(handPayoutMemoIn(data));
        setSettledMinor(readMinor(data.refundSettledMinor));
        // The committed figure rides every re-read, this one included: a decision writes it and
        // this is the read the decision path waits on, so leaving it out here left the header
        // reporting the settled half alone - "50.00 EGP (settled)" over a row that committed 50.00.
        setCommittedMinor(readMinor(data.orderRefundedMinor));
        setBaseMinor(readMinor(data.refundSettledBaseMinor));
        setSettledAt(data.refundSettledAt ?? null);
        const reason = unprovableReasonOf(caseRow, data);
        if (reason === null) {
          priced = true;
          return { caseRow, priced };
        }
        if (reason === "permanent") {
          permanent = true;
          return { caseRow, priced };
        }
        if (attempt < SETTLE_POLL.attempts - 1) {
          await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL.delayMs));
        }
      }
      return { caseRow, priced };
    } finally {
      setFigurePending(false);
      if (!priced && !permanent) setFigureExpired(true);
    }
  };

  // The refund of the buyer's money. The sentence above the button says what will
  // happen; nothing says it happened until the route has answered and the case has
  // been re-read, and a refusal is printed in the route's own words rather than
  // softened into something that reads like a near miss.
  const refundTheBuyer = async () => {
    setPosting(true);
    clearFailure();
    setRefundNote(null);
    // The write and the re-read are two steps with the money between them, so they are
    // two try blocks. In one, a good POST followed by a failed GET landed in the catch
    // and the screen said the refund was not recorded - and the fallback's own words gave
    // it away, because "this screen cannot tell whether the request reached the server" is
    // true of a failed POST and false of a failed read after a good one.
    try {
      await caseWrite(row, "decision", {
        outcome: "full_refund",
        reasonCode: refundReason ?? row.type ?? null,
      });
    } catch (err: any) {
      // The route's own sentence. On this arm it is the one that names the ceiling,
      // the dispute or the amount already given back, and a paraphrase would lose
      // the figure the person needs to act on.
      raiseFailure(
        "refund",
        err?.response?.data?.message ||
          "The refund was not recorded. Check the case and the payment provider before trying again: this screen cannot tell whether the request reached the server."
      );
      // The step that asked for this click is over, so it goes. Left standing it printed
      // "this sends X back ... and decides the case" directly under the route's refusal,
      // which on a ceiling refusal says the opposite about the same money, with a button
      // that refuses again. The refusal replaces the confirmation; what the person picked
      // and typed stays, because that is the decision the route just explained.
      setRefunding(false);
      setPosting(false);
      return;
    }
    // Past this line the money has moved, and nothing below may be reported as a refund
    // that did not happen.
    setRefunding(false);
    setRefundNote(
      `The refund was recorded on this case. ${refundable ?? "The rest of the order"} goes back to the buyer through the payment provider they paid with.`
    );
    try {
      const fresh = (await reReadUntilPriced()).caseRow;
      // The figure the route recorded, not the one this page worked out before the click:
      // another refund can land between the read and the click, and then the route refunds
      // the smaller true remainder while the sentence names the larger stale one.
      const recordedMinor = readMinor(fresh?.decisionAmountMinor);
      setRefundNote(
        `The refund was recorded on this case. ${
          recordedMinor !== null && recordedMinor !== undefined
            ? formatEgp(recordedMinor / 100)
            : (refundable ?? "The rest of the order")
        } goes back to the buyer through the payment provider they paid with.`
      );
    } catch {
      setRefundNote(
        "The refund was recorded on this case, and the case could not be re-read: the figures on this screen are the ones from before it. Reload the page to see the decision."
      );
    } finally {
      setPosting(false);
    }
  };

  // The refund of some of the lines, which is the same decision as the one above with a
  // narrower scope: the route splits the amount over the named lines and decides the case.
  // A refusal is the route's own sentence, and it keeps what the person picked and typed -
  // a refusal that wipes the form makes them rebuild a decision the server has just
  // explained.
  const refundPickedLines = async () => {
    if (!partReady || partMinor === null) return;
    setPosting(true);
    clearFailure();
    setPartNote(null);
    // Split for the same reason as the full refund above: a failed re-read after a good
    // POST is not a refund that did not happen.
    try {
      await caseWrite(row, "decision", {
        outcome: "partial_refund",
        amountMinor: partMinor,
        lineIds: pickedLines,
        reasonCode: refundReason ?? row.type ?? null,
      });
    } catch (err: any) {
      raiseFailure(
        "part",
        err?.response?.data?.message ||
          "The refund was not recorded. Check the case and the payment provider before trying again: this screen cannot tell whether the request reached the server."
      );
      // As above: the narrower confirmation goes with the refusal that answered it.
      setRefundingPart(false);
      setPosting(false);
      return;
    }
    setRefundingPart(false);
    setPartNote(
      `The refund was recorded on this case. ${formatEgp(partMinor / 100)} goes back to the buyer through the payment provider they paid with.`
    );
    try {
      const fresh = (await reReadUntilPriced()).caseRow;
      setPickedLines([]);
      setPartAmount("");
      const recordedMinor = readMinor(fresh?.decisionAmountMinor);
      setPartNote(
        `The refund was recorded on this case. ${
          recordedMinor !== null && recordedMinor !== undefined
            ? formatEgp(recordedMinor / 100)
            : formatEgp(partMinor / 100)
        } goes back to the buyer through the payment provider they paid with.`
      );
    } catch {
      setPartNote(
        "The refund was recorded on this case, and the case could not be re-read: the figures on this screen are the ones from before it. Reload the page to see the decision."
      );
    } finally {
      setPosting(false);
    }
  };

  // "waiting to be paid by hand" beside a cell that says nothing is owed is a card
  // arguing with itself.
  const stateCell = (): string => {
    if (blocked && !recorded && !taken) return "not payable by hand";
    if (recorded || taken) return settledWord("refunded");
    // An undecided case has no refund state to print, and printing the absence as
    // "no refund" reads like a decision of no refund - the one thing this case has
    // not had. What it does have is its own state, and that is what a person needs
    // here: whose turn it is.
    if (undecided) return caseStateWord(row.status);
    // The ledger outranks the waiting arms. A case can read `manual_pending` again with the settle
    // route's debit still on it - the reinstated-refund path moves a settled case back to waiting
    // when the dispute behind it is won - and the arms below would then name the provider as the
    // payer of money a person paid, or head it "Refund by hand" with no figure behind it.
    if (handPayoutRecorded) {
      return payerButNothingSettled ? stateWords("manual_pending") : settledWord("manual_settled");
    }
    // A row part of which has come back says so whether or not the ledger names a payer: the money is
    // back either way, and "Refund by hand" beside an amount still owed reads as nothing having moved.
    if (partlySettled) return settledWord("manual_pending");
    // The order's word, with the case's as the fallback - the same expression the decided
    // paragraph below prints, so the cell and that sentence answer one question with one word.
    // They used to read different fields: on a settled hand payout the order read "refunded" and
    // the case read "manual_settled", and the panel printed both on one screen (row 2617).
    if (!waiting) return settledWord(orderRefundStatus ?? row.refundStatus);
    if (noFigure === "covered") return "returned by the payment provider";
    if (noFigure === "no_decision") return "no refund agreed";
    // One word for one gap, whichever way the row reached it: money that went back and
    // cannot be priced from the row, or a payload that never carried the field (an older
    // server - the route sends a number now, so this arm is a shim and not a state). A
    // person cannot act on the difference: in both cases the action is to check before
    // paying anything. A second word for the same gap teaches a distinction they cannot
    // use, and a payload that omits the field is a contract violation - the fix for that
    // is a spec on the response shape, not a label on a money screen.
    if (noFigure === "unprovable" || noFigure === "unreadable") return "cannot be priced";
    return stateWords(row.refundStatus);
  };

  return (
    <section className="mb-10" aria-labelledby="case-refund-heading">
      <div className="bg-gray-800/80 rounded-xl shadow-lg p-6 border border-amber-700/40">
        <h2 id="case-refund-heading" className="text-lg font-bold text-gray-100 mb-1">
          {/* The heading is the first sentence on the panel, and it was the one sentence here that
              did not read the figure. On a row the payment provider had already covered it said
              "Refund by hand" directly over "the payment provider has already returned the whole of
              this decision ... so there is nothing to pay by hand", with the cell below it reading
              "returned by the payment provider" - two sentences on one screen disagreeing about
              whether the money had moved, and the one an operator reads first was the wrong one, on
              a row where acting on it pays the buyer twice. So it takes its own heading on both arms
              where it was contradicting a figure: the covered arm reads the cell's word, and a case
              decided with no money reads the sentence's. The two arms that keep "Refund by hand" are
              the ones whose sentence names a payout due and a figure missing - cannot be priced, and
              a payload that never carried the field - and the recorded and taken arms keep it as a
              payout in the past tense, with nothing left to invite. */}
          {blocked && !recorded && !taken
            ? "Refund, not payable by hand"
            : unconfirmed
              ? "Refund, not payable by hand"
              : waiting && noFigure === "covered"
                ? "Refund, returned by the payment provider"
                : waiting && noFigure === "no_decision"
                  ? // A case decided with no money. The cell says "no refund agreed" and the sentence
                    // says nothing is to be paid by hand, so a heading inviting a hand payout is the
                    // covered row's shape with the money risk removed - and there is no action on the
                    // row to invite anyone to. The word takes the sentence's own phrase rather than
                    // the cell's: "Refund, no refund agreed" would say the word twice.
                    "Refund, no amount agreed"
                  : waiting || recorded || taken
                    ? "Refund by hand"
                    : "Case on this order"}
        </h2>
        {paymentCaveat ? (
          <p
            className="mb-4 rounded-md border border-amber-700/60 bg-amber-950/30 px-3 py-2 text-sm text-amber-200"
            role="status"
          >
            {paymentCaveat}
          </p>
        ) : null}
        {blocked ? (
          <p className="text-sm text-amber-300 mb-4" role="status">
            {blocked}
          </p>
        ) : waiting ? (
          <p className="text-sm text-gray-400 mb-4">
            {noFigure === "unreadable"
              // About the screen, not the order. This arm is a payload that did not carry the
              // field, and on that payload the order may well record the figure - the server
              // simply did not send it. Saying the order does not record it would be a claim
              // about the row made from a gap in a response. The real unprovable row below
              // keeps the sentence about the order, because there it is true.
              ? "This screen was not given what has already been returned on this case. Check the provider before paying anything by hand. " +
                closeExit(closeOnly, true)
              : noFigure === "covered"
                ? coveredSentence(coveredMinor, decisionMinor) + closeExit(closeOnly)
                : noFigure === "no_decision"
                  ? "No refund amount was agreed on this case, so there is nothing to pay by hand. " +
                    closeExit(closeOnly)
                  : noFigure === "unprovable"
                    ? closeOnly
                      // Not "the money is already back with the buyer": a zero marker
                      // cannot prove that, and this screen does not get to infer it from
                      // the status. Say what the order reads and what the exit does, the
                      // same shape closeExit uses.
                      ? "This order does not record what has already been returned on this case, so this screen cannot name a figure and cannot say how much is still owed. The order reads as refunded, so this case can be closed from here without a hand payout: recording it closes the case as settled, and it pays nobody."
                      // Who acts next decides the sentence, and the order's refund status is the
                      // field every writer's guard reads (row 4261). `manual` and `manual_pending`
                      // are a person's: a provider refund may still be in flight behind a hand
                      // payout, so the row says the order does not record what was returned and
                      // sends the reader to the provider before they pay. `pending` is the sweep's,
                      // so the row says what the pass does instead of claiming the order recorded
                      // nothing.
                      : orderRefundStatus === "manual" || orderRefundStatus === "manual_pending"
                        ? "This order does not record what has already been returned on this case. Check the provider before paying anything by hand. " +
                          (reopen === null
                            ? "This screen could not read whether the case can be reopened."
                            : reopen.available
                              ? "The way out is to reopen the case with the button below, then decide it again."
                              : "")
                        : SETTLE_PENDING_SENTENCE
                    : partlySettled
                      // Both facts are real on this row, so the sentence says both rather than picking
                      // one: this much of the decision has come back and this much is still owed. Each
                      // figure carries its own word, so "30.00 EGP is still owed" cannot be read as
                      // the whole decision, and the returned figure names no sender - it is the
                      // marker's movement, and on a mixed row two senders made it.
                      ? partlySettledSentence
                      : "This order's refund was decided by hand and has not been paid out yet. The money moves outside this dashboard: pay the buyer, then record it here."}
          </p>
        ) : recorded ? null : taken ? (
          // Someone else settled it while this page was open: the money is recorded,
          // whatever the status word still says. The row's own status is stale by
          // definition here, so it is not printed.
          <p className="text-sm text-gray-400 mb-4">This case's refund is already recorded as paid.</p>
        ) : undecided ? (
          // One screen, one story. This sentence used to say a refund of the buyer's
          // money is not recorded here, directly above the section that records one.
          // It also used to print the refund section's own sentence whenever the form was
          // not offered, so the same three-fact line appeared twice on one screen: once
          // here and once under "Refund the buyer". The intro says the case's state; the
          // money's state is said once, where the control the reader is looking for is.
          <p className="text-sm text-gray-400 mb-4">
            No decision has been made on this case yet.{" "}
            {refundOffered
              ? "A refund of the buyer's money is recorded from this screen, and so are the two closes that pay nobody. Whichever you choose decides the case."
              : null}
          </p>
        ) : unconfirmed ? (
          // The sentence a person acts on. "Pay it, then record it here" was printed on this arm
          // with the provider never asked, and on a refused read it is an instruction to pay a
          // buyer twice. The row is not a payout waiting; it is a question the provider has to
          // answer first.
          <p className="text-sm text-amber-300 mb-4" role="status">
            Nobody could read this refund at the payment provider, so nothing here is settled as
            paid, and nothing is paid by hand from this screen. Check the provider first: if a
            refund is already there, paying it by hand pays the buyer twice. If it is not, reopen
            the case and decide it again - deciding a decided case changes nothing.
          </p>
        ) : closedWithoutMoney ? (
          <p className="text-sm text-gray-400 mb-4">
            {row.decisionOutcome === "no_refund"
              ? "This case was closed with no refund: no money was agreed, and nothing is paid by hand."
              : "This case was closed as a replacement: no money was agreed, and nothing is paid by hand."}
          </p>
        ) : (
          <p className="text-sm text-gray-400 mb-4">
            {row.refundStatus
              ? handPayoutRecorded
                ? // The ledger decided this word, so the sentence may not attribute it to the order:
                  // on an ordinary hand settle the order reads "refunded" while the case records a
                  // payout, and quoting the order's word as the case's would be the same false
                  // attribution the chargeback close had, one level down (row 2617).
                  // No "Nothing is paid by hand from this screen" here. That tail arrived with
                  // #1395 and is true wherever the sentence only quotes a word, but on a case that
                  // records a hand payout it retracts the clause in front of it: the person reading
                  // it just paid this by hand. It stays on the order-carrying arm, where it is true.
                  `This case is decided, and this case records a hand payout: its refund reads "${settledWord(orderRefundStatus ?? row.refundStatus)}".`
                : `This case is decided, and the order's refund reads "${settledWord(orderRefundStatus ?? row.refundStatus)}". Nothing is paid by hand from this screen.`
              : "This case is decided and the order records no refund. Nothing is paid by hand from this screen."}
          </p>
        )}

        {/* The reference the payout was recorded with, on the load that reaches this arm rather than
            on the click that recorded it. The click's own line below holds it in state because the
            re-read could not answer it; now it can, and a settled row that prints "paid by hand" with
            a figure and no reference leaves off the screen the one thing a person reconciles against
            a bank statement. Not drawn twice: on the click arm the line below already prints it. */}
        {handPayoutRecorded && !recorded ? (
          handPayoutReference ? (
            <p className="text-sm text-gray-300 mb-4">
              Reference: <span className="font-semibold text-gray-100">{handPayoutReference}</span>
            </p>
          ) : handPayoutReference === null ? (
            <p className="text-sm text-gray-400 mb-4">
              No transfer reference was recorded with this payout.
            </p>
          ) : (
            <p className="text-sm text-amber-300 mb-4" role="status">
              The reference this payout was recorded with could not be read. Reload to try again.
            </p>
          )
        ) : null}

        <dl className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-5">
          <div>
            {/* An instruction to pay, only while there is something to pay: a
                paid case that still says "amount to pay the buyer" over a
                figure is telling a person to pay money twice, and so is one
                where the provider already returned the money. And the reverse
                of that: a waiting row this screen could not price kept the
                label "Refund amount" over a cell with no figure, which
                promises a figure on the one row where the paragraph above has
                just said there is none. Three states, three labels.

                The close-only arm gets a fourth, because "Hand payout" is a
                contradiction there: its paragraph says nothing is paid by hand and its
                only control is the close that pays nobody. That row is not about a
                payout at all - the exit is to close the case as settled - so the label
                names the exit and "Not on record" answers it. The arms that are not
                close-only keep "Hand payout", because their paragraph sends the person
                to check the provider before paying anything by hand, which is a payout. */}
            <dt className="text-xs uppercase tracking-wide text-gray-400">
              {waiting
                ? payableMinor !== null
                  ? "Amount to pay the buyer"
                  : closeOnly
                    ? "Settlement"
                    : "Hand payout"
                : "Refund amount"}
            </dt>
            <dd className={amountNotRecorded ? "font-semibold text-gray-300" : "text-2xl font-bold text-amber-300"}>
              {undecided
                ? "Not decided"
                : recorded || taken
                  ? // The money moved, so the cell has to say how much. Priced from the row, a
                    // settled payout answers `covered` - the marker is at the decision and
                    // there is no base - and the cell printed "No hand payout" under a label
                    // reading "Refund amount"; on a legacy row with no marker behind the
                    // status it printed "Unprovable". Both are the screen refusing a figure
                    // for money it has just recorded.
                    //
                    // The two arms print from different sources on purpose. Recorded: what
                    // this click recorded, held in state, because a hand payout pays the
                    // decision LESS what the provider already returned - the decision is the
                    // wrong figure exactly on the row where part of it had already gone back,
                    // and the re-read cannot supply the right one once the row reads
                    // refunded. Taken: the decision, because on that arm nobody paid by hand;
                    // another admin settled the case and the decision is what the provider
                    // settled. `?? decisionMinor` covers a page that reloaded after the
                    // record, where the click is no longer in memory.
                    formatEgp((recorded ? recordedMinor ?? decisionMinor : decisionMinor) / 100)
                  : amount ??
                  (noFigure === "covered"
                    ? // A settled row names the refund amount that is recorded, whatever paid it -
                      // the ledger marker decides who paid, not whether an amount is shown. A row
                      // still waiting on a hand payout keeps "No hand payout", where that is true:
                      // the provider returned the decision and nobody paid by hand (row 2617).
                      row.refundStatus === "manual_settled"
                      ? coveredMinor !== null
                        ? formatEgp(coveredMinor / 100)
                        : "Not on record"
                      : "No hand payout"
                    : noFigure === "no_decision"
                      ? "None agreed"
                      : noFigure === "unprovable"
                        ? figurePending
                          ? "Checking"
                          : figureExpired
                            ? "Not in yet"
                            : "Not on record"
                        : "Not on record")}
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-gray-400">Order</dt>
            <dd className="font-semibold text-gray-200">{orderRef}</dd>
          </div>
          <div>
            {/* The cell holds the case's own state only while nothing has been decided; once a
                decision exists it holds the refund's state, and the label says so rather than
                leaving a reader to guess which field the word came from (row 2617). */}
            <dt className="text-xs uppercase tracking-wide text-gray-400">
              {undecided ? "Case state" : "Refund state"}
            </dt>
            <dd className="font-semibold text-gray-200">{stateCell()}</dd>
          </div>
        </dl>

        {/* The case's own facts, so a person deciding it does not have to hold the queue
            in their head: what the buyer says happened, when it opened, whose clock is
            running and whether the seller answered. Read from the case's row, not
            composed here. */}
        <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-5 text-sm">
          <div>
            <dt className="text-xs uppercase tracking-wide text-gray-400">The buyer says</dt>
            <dd className="font-semibold text-gray-200">{caseTypeWord(row.type)}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-gray-400">Opened</dt>
            <dd className="font-semibold text-gray-200">{row.openedAt ? ago(row.openedAt) : "not recorded"}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-gray-400">Seller&apos;s clock</dt>
            <dd className="font-semibold text-gray-200">{sellerClockCell(row)}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-gray-400">Seller</dt>
            <dd className="font-semibold text-gray-200">{sellerAnsweredCell(row)}</dd>
          </div>
        </dl>

        {/* What the buyer photographed. The links are signed and expire: a reader gets a
            link, never a handle on the object. */}
        {photos.length > 0 && (
          <div className="mt-2 mb-5 border-t border-divider-on-dark pt-5">
            <h3 className="text-sm font-semibold text-gray-200 mb-2">What the buyer photographed</h3>
            <div className="flex flex-wrap gap-3">
              {photos.map((photo, index) => (
                <a key={photo.url} href={photo.url} target="_blank" rel="noreferrer" className="block">
                  {/* next/image, unoptimized: the URL is a signed link that expires, so there is
                      no host to add to next.config's remote patterns and nothing to optimise -
                      the optimizer would have to fetch a link that dies with the page. The
                      96px width/height is the box h-24 w-24 already gave it, so the photo
                      renders at exactly the size it did as a bare img element. */}
                  <Image
                    src={photo.url}
                    alt={`Photo ${index + 1} of ${photos.length}, attached to this case`}
                    width={96}
                    height={96}
                    unoptimized
                    className="h-24 w-24 rounded-md border border-gray-700 object-cover"
                  />
                </a>
              ))}
            </div>
          </div>
        )}

        {/* The case's own log. The route has always returned it and nothing drew it, so
            an admin was told to "read what passed between the buyer and the seller" by a
            notice, and handed a screen that showed neither. */}
        <div className="mt-2 mb-5 border-t border-divider-on-dark pt-5">
          <h3 className="text-sm font-semibold text-gray-200 mb-2">What has happened on this case</h3>
          {events.length === 0 ? (
            // Row 1311's remaining half: an empty stream used to render nothing at all, so a case
            // with no events and a case whose log this build cannot draw looked the same - an
            // absence of a section. It says which it is instead. The read that fills this comes from
            // the case route with the case itself, so "no events on record" is a fact about the
            // case, not about a request that failed: a failed read never reaches this panel.
            <p className="text-sm text-gray-400" data-testid="case-log-empty">
              This case has no events on record. Nothing has been logged on it yet.
            </p>
          ) : (
          <ol className="space-y-2">
              {events.map((event, index) => {
                const closeReason = event.kind === "refund_settled"
                  ? event.reasonCode === "provider_refund"
                    ? "The payment provider had already paid this refund."
                    : event.reasonCode === "hand_payout_recorded"
                      ? "A hand payout had already been recorded on this order."
                      : // A code this build does not map is still a reason that was recorded, so
                        // the log says that much rather than printing the token itself. Null when
                        // no code came at all: then there is nothing to describe.
                        event.reasonCode
                        ? UNKNOWN_CLOSE_REASON
                        : null
                  : null;
                const note = event.note || closeReason;
                return (
                  <li key={event.id ?? `${event.at ?? ""}-${index}`} className="text-sm text-gray-300">
                    <span className="text-xs text-gray-500">
                      {eventWhen(event.at)}
                      {actorWords(event.actorType) ? ` · ${actorWords(event.actorType)}` : ""}
                    </span>
                    <div className="font-medium text-gray-200">{eventWords(event.kind, event)}</div>
                    {typeof event.amountMinor === "number" && event.amountMinor > 0 && refundAttributedFigure(event) === null && (
                      <div className="text-amber-300">{formatEgp(event.amountMinor / 100)}</div>
                    )}
                    {note && <p className="mt-0.5 text-gray-400">{note}</p>}
                    {!closeReason && event.reasonCode && <p className="mt-0.5 text-xs text-gray-500">{event.reasonCode}</p>}
                  </li>
                );
              })}
            </ol>
          )}
        </div>

        {/* Row 1302: the closes that pay nobody. Offered only while the case is still
            open - a decided case has its own control, reopen, and offering a second
            decision here would be a button that always refuses. */}
        {!row.decidedAt && (
          <div className="mt-2 mb-5 border-t border-divider-on-dark pt-5">
            <h3 className="text-sm font-semibold text-gray-200 mb-2">
              Close this case without paying the buyer
            </h3>
            {closing === null ? (
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={() => setClosing("no_refund")}
                  disabled={posting}
                  className="px-4 py-2 rounded-md border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-60"
                >
                  Close with no refund
                </button>
                <button
                  type="button"
                  onClick={() => setClosing("replacement")}
                  disabled={posting}
                  className="px-4 py-2 rounded-md border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-60"
                >
                  Close as a replacement
                </button>
              </div>
            ) : (
              <div className="rounded-lg border border-amber-600/50 bg-amber-950/30 p-4">
                <p className="text-sm text-amber-200 mb-3">
                  {closing === "no_refund"
                    ? noRefundConfirmation(orderStatus)
                    : REPLACEMENT_SENTENCE}
                </p>
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={() => closeCase(closing)}
                    disabled={posting}
                    className="px-4 py-2 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-500 disabled:opacity-60 flex items-center gap-2"
                  >
                    {posting && <Loader2 className="animate-spin w-4 h-4" />}
                    Yes, close the case
                  </button>
                  <button
                    type="button"
                    onClick={() => setClosing(null)}
                    disabled={posting}
                    className="px-4 py-2 rounded-md border border-gray-600 text-gray-300 hover:bg-gray-700"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {/* This block's own refusal, under the control that raised it. The close control sits
                near the top of the panel, so a shared sentence at the foot put the answer to this
                click about 500px below it, past the whole refund block. */}
            {refusals.close}
            {closeNote && (
              <p className="text-sm text-emerald-300 mt-3" role="status">
                {closeNote}
              </p>
            )}
            {orderStamp?.reconciliationKind === "completion_refused" && (
              <p className="text-sm text-amber-300 mt-2" role="status">
                The order could not complete, so it is stamped for the reconciliation queue and a
                person has to clear it there.
              </p>
            )}
          </div>
        )}

        {/* The refund of the buyer's money, which is the decision this screen could not
            record at all: the two closes above pay nobody. Offered only on a case the
            route will decide, so a decided case gets reopen and never a second
            decision. */}
        {refundableCase && (
          <div className="mt-2 mb-5 border-t border-divider-on-dark pt-5">
            {/* The heading is the block's, and it is the first thing an operator reads: on a payment
                the bank is holding, "Refund the buyer" invites a click the server refuses. It says what
                the block can actually do instead. */}
            <h3 className="text-sm font-semibold text-gray-200 mb-2">
              {paymentUnderChargeback ? "No refund on this payment" : "Refund the buyer"}
            </h3>
            {nothingToRefundSentence !== null ? (
              <p className="text-sm text-gray-400" role="status">
                {nothingToRefundSentence}
              </p>
            ) : (
              <>
                {/* The reason, above both refunds. It is recorded on whichever decision is
                    recorded, and under the first refund's own sentence it read as that
                    button's field - a control that looked like it belonged to one action
                    while two actions send it. */}
                <label
                  htmlFor="case-refund-reason"
                  className="block text-sm font-semibold text-gray-300 mb-1"
                >
                  The reason recorded on the refund
                </label>
                <select
                  id="case-refund-reason"
                  value={refundReason ?? row.type ?? "other"}
                  onChange={(e) => setRefundReason(e.target.value)}
                  disabled={posting}
                  className="block w-full sm:w-96 border border-gray-700 bg-gray-900 text-gray-200 px-3 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 mb-1"
                >
                  {CASE_REASONS.map((reason) => (
                    <option key={reason.value} value={reason.value}>
                      {reason.label}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-gray-500 mb-4">
                  Both refunds below record this reason on the decision.
                </p>

                {/* The lines first: the common case is one damaged line out of several, and
                    the whole remainder is the larger action, so the larger one goes second.
                    The rows carry what the line is, how many, and what it cost - never what
                    is left on it, because that figure is the route's and this read does not
                    have it. The route refuses a refund that names no line and one with no
                    amount, so the button below waits for both; an amount above what the
                    picked lines have left comes back as the route's own sentence with its
                    cap, and the picks and the amount stay where they are. */}
                {lines.length > 0 && (
                  <div className="border-t border-divider-on-dark pt-4">
                    <h4 className="text-sm font-semibold text-gray-200 mb-2">
                      Refund the lines that came back
                    </h4>
                    <p className="text-sm text-gray-300 mb-3">
                      Pick the lines that came back and name what goes back for them. This decides
                      the case, like any other decision on it.
                    </p>
                    {/* The name gets the row's first line to itself and wraps, so it is whole
                        at every width. It used to share a line with the quantity and the
                        amount with `truncate`, which at a 390 viewport cut it to "Wool r..."
                        with no way to reach the rest: the one fact that tells two lines
                        apart, hidden in the picker whose whole job is telling them apart. A
                        title attribute would not be an answer, because a touch screen never
                        shows one. The quantity and the amount keep their own line, so neither
                        of those wraps either. */}
                    <ul className="mb-3 space-y-2">
                      {lines.map((line) => (
                        <li key={line.id} className="py-1">
                          <div className="flex items-start gap-3">
                            <input
                              id={`case-refund-line-${line.id}`}
                              type="checkbox"
                              checked={pickedLines.includes(line.id)}
                              disabled={posting}
                              onChange={(e) =>
                                setPickedLines((picked) =>
                                  e.target.checked
                                    ? [...picked, line.id]
                                    : picked.filter((id) => id !== line.id)
                                )
                              }
                              className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-600 bg-gray-900 text-amber-500"
                            />
                            <label
                              htmlFor={`case-refund-line-${line.id}`}
                              className="text-sm text-gray-200 min-w-0 flex-1 [overflow-wrap:anywhere]"
                            >
                              {line.title || "A line on this order"}
                            </label>
                          </div>
                          <div className="mt-1 flex items-center justify-between gap-3 pl-7">
                            <span className="text-xs text-gray-400">
                              {typeof line.quantity === "number" ? `Quantity: ${line.quantity}` : ""}
                            </span>
                            <span className="text-sm text-blue-300 text-right">
                              {formatEgp(line.price)}
                            </span>
                          </div>
                        </li>
                      ))}
                    </ul>
                    <label
                      htmlFor="case-part-amount"
                      className="block text-sm font-semibold text-gray-300 mb-1"
                    >
                      The amount that goes back for those lines
                    </label>
                    <input
                      id="case-part-amount"
                      type="text"
                      inputMode="decimal"
                      value={partAmount}
                      disabled={posting}
                      onChange={(e) => setPartAmount(e.target.value)}
                      placeholder="0.00"
                      className="block w-full sm:w-48 border border-gray-700 bg-gray-900 text-gray-200 px-3 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 mb-3"
                    />
                    {/* Guidance, in body colour, never in the warning colour: the warning is
                        for a refusal that came back from the route, not for a form nobody has
                        filled in yet. */}
                    {!partReady && (
                      <p className="text-sm text-gray-400 mb-3" role="status">
                        {pickedLines.length === 0
                          ? "Pick the lines and name the amount that goes back."
                          : "Name the amount that goes back for the lines you picked, above zero."}
                      </p>
                    )}
                    {refundingPart && partReady ? (
                      <div className="rounded-lg border border-amber-600/50 bg-amber-950/30 p-4">
                        <p className="text-sm text-amber-200 mb-3">
                          This refunds {partFigure} on {orderRef} to the buyer {partScope},
                          through the payment provider the buyer paid with. Recording it re-prices the
                          shop&apos;s ledger for this order from the order&apos;s state, which is not
                          always the refund amount. It decides the case and cannot be undone from this
                          screen.
                        </p>
                        <div className="flex flex-wrap gap-3">
                          <button
                            type="button"
                            onClick={refundPickedLines}
                            disabled={posting}
                            className="px-4 py-2 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-500 disabled:opacity-60 flex items-center gap-2"
                          >
                            {posting && <Loader2 className="animate-spin w-4 h-4" />}
                            Yes, refund {partFigure}
                          </button>
                          <button
                            type="button"
                            onClick={() => setRefundingPart(false)}
                            disabled={posting}
                            className="px-4 py-2 rounded-md border border-gray-600 text-gray-300 hover:bg-gray-700"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setRefundingPart(true)}
                        disabled={!partReady || posting}
                        className="px-4 py-2 rounded-md border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-60"
                      >
                        Refund {partFigure ?? "these lines"} to the buyer
                      </button>
                    )}
                    {refusals.part}
                  </div>
                )}

                {/* The whole remainder, second: it takes everything left on the order in one
                    decision, which is the largest sum this screen can move. */}
                <div className="mt-5 border-t border-divider-on-dark pt-4">
                  <h4 className="text-sm font-semibold text-gray-200 mb-2">
                    Refund the rest of the order
                  </h4>
                  <p className="text-sm text-gray-300 mb-3">
                    This refunds the rest of the order, {refundable}, through the payment provider the
                    buyer paid with.
                  </p>
                  {refunding ? (
                    <div className="rounded-lg border border-amber-600/50 bg-amber-950/30 p-4">
                      <p className="text-sm text-amber-200 mb-3">
                        This sends {refundable} back to the buyer on {orderRef} for everything on the
                        order, and decides the case. Recording it re-prices the shop&apos;s ledger for
                        this order from the order&apos;s state, which is not always the refund amount. It
                        cannot be undone from this screen.
                      </p>
                      <div className="flex flex-wrap gap-3">
                        <button
                          type="button"
                          onClick={refundTheBuyer}
                          disabled={posting}
                          className="px-4 py-2 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-500 disabled:opacity-60 flex items-center gap-2"
                        >
                          {posting && <Loader2 className="animate-spin w-4 h-4" />}
                          Yes, refund {refundable}
                        </button>
                        <button
                          type="button"
                          onClick={() => setRefunding(false)}
                          disabled={posting}
                          className="px-4 py-2 rounded-md border border-gray-600 text-gray-300 hover:bg-gray-700"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setRefunding(true)}
                      className="px-4 py-2 rounded-md border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-60"
                    >
                      Refund {refundable} to the buyer
                    </button>
                  )}
                  {refusals.refund}
                </div>
              </>
            )}
          </div>
        )}

        {/* Both refund notes, and the reopen note, sit outside the blocks that produce them.
            They used to live inside the refund form, which is drawn only while the case is
            undecided - so the moment the re-read returned the decided case the route had just
            written, the form unmounted and took the confirmation with it: after a successful
            refund the screen said nothing at all. A note about money that has moved may not
            depend on the state that money changed. */}
        {refundNote && (
          <p className="text-sm text-emerald-300 mt-3" role="status">
            {refundNote}
          </p>
        )}
        {partNote && (
          <p className="text-sm text-emerald-300 mt-3" role="status">
            {partNote}
          </p>
        )}

        {/* Outside the decided-case block on purpose: a successful reopen clears decidedAt,
            so a note inside it would vanish the moment it was needed. */}
        {reopenNote && (
          <p className="text-sm text-emerald-300 mt-3 mb-5" role="status">
            {reopenNote}
          </p>
        )}

        {/* Commit 2: reopen, on the decided case. The refusals are said here, before any
            click, from the server's own rule: a button that fails after it is pressed
            is the thing this control must not be. Not drawn when the server sent no answer:
            a heading with no sentence under it says nothing. */}
        {/* The figure the order records as still owed, with the one control that withdraws it.
            Its own confirm step and its own failure line: this removes a money figure from the
            record, and the sentence says what the click does and does not do rather than asking
            whether the person is sure. */}
        {orderRefundOwedMinor !== null && orderRefundOwedMinor !== undefined && (
          <div className="mt-2 mb-5 border-t border-divider-on-dark pt-5">
            <h3 className="text-sm font-semibold text-gray-200 mb-2">The amount this order still owes</h3>
            <p className="text-sm text-gray-300 mb-3">
              The order records{' '}
              <span className="font-semibold text-gray-100">{formatEgp(orderRefundOwedMinor / 100)}</span> as still
              owed. It was recorded by the clear that ended an unattributed refund, and while this order&apos;s refund is
              live it is the figure the refund queue prices from.
            </p>
            {clearOwedFailure && (
              <p className="text-sm text-red-400 mb-3" role="alert">{clearOwedFailure}</p>
            )}
            {clearingOwed ? (
              <div className="rounded-lg border border-amber-600/50 bg-amber-950/30 p-4">
                <p className="text-sm text-amber-200 mb-3">
                  This withdraws the figure. It does not set it to zero: the order will record no amount owed, which is a
                  different statement from owing nothing, and the case log keeps the figure that was there and who withdrew
                  it. It moves no money and cannot be undone from this screen.
                </p>
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={clearRecordedOwed}
                    disabled={posting}
                    className="px-4 py-2 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-500 disabled:opacity-60 flex items-center gap-2"
                  >
                    {posting && <Loader2 className="animate-spin w-4 h-4" />}
                    Yes, clear the figure
                  </button>
                  <button
                    type="button"
                    onClick={() => setClearingOwed(false)}
                    disabled={posting}
                    className="px-4 py-2 rounded-md border border-gray-600 text-gray-300 hover:bg-gray-700"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setClearingOwed(true)}
                disabled={posting}
                className="px-4 py-2 rounded-md border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-60"
              >
                Clear the recorded amount
              </button>
            )}
          </div>
        )}
        {clearedOwedNote && (
          <p className="text-sm text-green-400 mb-4" role="status">{clearedOwedNote}</p>
        )}

        {refreshFailed ? (
          <div className="mt-2 mb-5 border-t border-divider-on-dark pt-5">
            <p className="text-sm text-amber-300" role="status">
              The case could not be re-read after the payout was recorded, so the figures above may be
              out of date until the page is reloaded.
            </p>
          </div>
        ) : row.decidedAt && reopen && (
          <div className="mt-2 mb-5 border-t border-divider-on-dark pt-5">
            <h3 className="text-sm font-semibold text-gray-200 mb-2">This case is decided</h3>
            {reopenRequest?.request ? (
              <div className="mb-3 rounded-lg border border-gray-700 bg-gray-800/40 p-3">
                <p className="text-xs font-semibold text-gray-300">
                  {reopenRequest.request.status === "requested"
                    ? "The buyer asked for this case to be looked at again"
                    : reopenRequest.request.status === "accepted"
                      ? "The buyer asked, and the case was reopened"
                      : "The buyer asked, and the request was refused"}
                </p>
                <p className="mt-1 text-sm text-gray-200 whitespace-pre-line">{reopenRequest.request.note}</p>
                {/* The evidence the buyer attached, openable. The line below counts it; a count is not
                    evidence, and the rule this screen decides on rests on an admin having read what
                    the buyer attached. The links are the case read's own signed URLs, minted per read
                    and expiring in ten minutes, so this is the same treatment the case's photos get. */}
                {Array.isArray(reopenRequest.request.photos) && reopenRequest.request.photos.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-3">
                    {reopenRequest.request.photos.map((url: string, index: number) => (
                      <a key={url} href={url} target="_blank" rel="noreferrer" className="block">
                        <Image
                          src={url}
                          alt={`Photo ${index + 1} of ${reopenRequest.request.photos.length}, attached to the buyer's request`}
                          width={96}
                          height={96}
                          unoptimized
                          className="h-24 w-24 rounded-md border border-gray-700 object-cover"
                        />
                      </a>
                    ))}
                  </div>
                ) : null}
                <p className="mt-1 text-xs text-gray-400">
                  Asked on {new Date(reopenRequest.request.requestedAt).toLocaleDateString()}
                  {/* The absence, printed. A note that says "see the photo" with no photo attached
                      used to read as a note with no evidence line at all, which is the one place the
                      admin decides. */}
                  {reopenRequest.request.photoCount
                    ? ` - ${reopenRequest.request.photoCount} photo(s)`
                    : " - no photos attached"}
                  {reopenRequest.request.windowEndsAt
                    ? ` - the window closed on ${new Date(reopenRequest.request.windowEndsAt).toLocaleDateString()}`
                    : ""}
                </p>
                {reopenRequest.request.refusalReason ? (
                  <p className="mt-1 text-xs text-gray-400">Refused: {reopenRequest.request.refusalReason}</p>
                ) : null}
                {reopenRequest.request.status === "requested" ? (
                  <div className="mt-3">
                    {/* Agreeing is the reopen above; this is the other answer, and it carries a
                        reason because the buyer reads it back on their own case page. */}
                    <label htmlFor="reopen-refusal" className="block text-xs text-gray-300 mb-1">
                      Why not reopen it? The buyer reads this.
                    </label>
                    <input
                      id="reopen-refusal"
                      value={reopenRefusal}
                      onChange={(event) => setReopenRefusal(event.target.value)}
                      className="w-full rounded-md border border-gray-600 bg-gray-900 px-3 py-2 text-sm text-gray-100"
                    />
                    <button
                      type="button"
                      onClick={refuseReopenRequest}
                      disabled={!reopenRefusal.trim() || posting}
                      className="mt-2 px-3 py-2 rounded-md border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-60"
                    >
                      Refuse the request
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
            {reopen && !reopen.available ? (
              // The route's own sentence and nothing else: it already says the case cannot be
              // reopened, so a prefix here printed the same refusal twice in one line - and on the
              // legacy arm a third time, from the paragraph that pre-announced it.
              <p className="text-sm text-amber-300" role="status">
                {reopen.refusal?.message}
              </p>
            ) : reopen?.available && !reopening ? (
              <button
                type="button"
                onClick={() => setReopening(true)}
                disabled={posting}
                className="px-4 py-2 rounded-md border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-60"
              >
                Reopen this case
              </button>
            ) : reopen?.available ? (
              <div className="rounded-lg border border-amber-600/50 bg-amber-950/30 p-4">
                <p className="text-sm text-amber-200 mb-3">{REOPEN_SENTENCE}</p>
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={reopenCase}
                    disabled={posting}
                    className="px-4 py-2 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-500 disabled:opacity-60 flex items-center gap-2"
                  >
                    {posting && <Loader2 className="animate-spin w-4 h-4" />}
                    Yes, reopen the case
                  </button>
                  <button
                    type="button"
                    onClick={() => setReopening(false)}
                    disabled={posting}
                    className="px-4 py-2 rounded-md border border-gray-600 text-gray-300 hover:bg-gray-700"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
            {refusals.reopen}
          </div>
        )}

        {/* The declare control comes first, above the settle field, because the field on screen
            has to belong to the button you are about to press. It used to sit below: the settle
            reference was visible before anything was pressed, directly above both buttons, and the
            declare arm's note only appeared after its own press - so someone who came to declare a
            non-payout could type a bank reference, press the button, and watch the field become
            irrelevant while the note they now needed was empty. The two arms are now read in the
            order they are used. */}
        {/* A hand payout made outside this screen writes nothing at all - no ledger key, no
            settled marker, no status - so a decided case can sit here with the money already
            gone and every guard reading a clean order. The reopen guard refuses to let this
            order move until somebody says which it was; this is that answer, and it is the
            only one that neither pays the buyer again nor throws the decision away. */}
        {waiting && row.handPayoutOverdueAt && (
          <div className="mt-4">
            {declaredNote ? (
              <p className="text-sm text-green-400" role="status">
                <span className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4" /> {declaredNote}
                </span>
              </p>
            ) : declaring ? (
              <div className="rounded-lg border border-gray-600 bg-gray-900/60 p-4">
                <label htmlFor="no-payout-note" className="block text-sm font-semibold text-gray-300 mb-1">
                  What you checked, and why no payout was recorded
                </label>
                <input
                  id="no-payout-note"
                  value={noPayoutNote}
                  onChange={(e) => setNoPayoutNote(e.target.value)}
                  // Measured, not guessed: the field is sm:w-96 (384px) less px-3 (24) and the 2px
                  // border, 358px of usable width, and the first string here -
                  // "Bank statement and the provider's refund list, both show nothing" - clipped at
                  // "refund lis" in the rendered panel. This one is the same length class as the
                  // settle reference's placeholder beside it, which measures 287.6px.
                  placeholder="Bank statement and provider list"
                  className="block w-full sm:w-96 border border-gray-700 bg-gray-900 text-gray-200 px-3 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 mb-3"
                />
                <p className="text-xs text-gray-400 mb-3">
                  This records that you looked and found no payout for this decision. Say where you
                  looked and what you found - at least {PAYOUT_NOTE_MIN_CHARS} characters, the same
                  sentence the route asks for. It does not cancel the decision, close the case or move
                  any money, and the question comes back in a day if nothing is recorded.
                </p>
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={declareNoPayout}
                    disabled={posting || !payoutNoteIsASentence(noPayoutNote)}
                    className="px-4 py-2 rounded-md border border-gray-500 text-gray-100 hover:bg-gray-700 disabled:opacity-60 flex items-center gap-2"
                  >
                    {posting && <Loader2 className="animate-spin w-4 h-4" />}
                    Declare that no payout was recorded
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeclaring(false)}
                    disabled={posting}
                    className="px-4 py-2 rounded-md border border-gray-600 text-gray-300 hover:bg-gray-700"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setDeclaring(true)}
                className="px-4 py-2 rounded-md border border-gray-600 text-gray-200 hover:bg-gray-700"
              >
                No payout was recorded
              </button>
            )}
            {refusals.declare}
          </div>
        )}
        {(closeOnly || (waiting && payableMinor !== null)) && (
          <>
            <label htmlFor="settle-reference" className="block text-sm font-semibold text-gray-300 mb-1">
              {closeOnly ? "Note for the case (optional)" : "Transfer or receipt reference (required)"}
            </label>
            <input
              id="settle-reference"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              // The field is 358px of usable width (sm:w-96's 384, minus px-3's 24, minus the 2px
              // border), and its font is ui-sans-serif at 16px here and at 14px on the refunds page
              // - both read from the computed style, not assumed. The old required string ran past
              // that at every render tried (508px and 401px in two browsers), so it clipped at "for
              // the" and the guidance was hidden rather than shortened. The replacement measures
              // 287.6px here and 251.7px at 14px on the refunds page. The label above already says
              // "Transfer or receipt reference" and the note below already says what the reference
              // is for, so the placeholder only has to say where to find it. This arm has no note
              // under it, so its placeholder carries the whole prompt and says what to write as
              // well as where.
              placeholder={closeOnly ? "What you saw, and where" : "Bank, wallet or receipt it came from"}
              className="block w-full sm:w-96 border border-gray-700 bg-gray-900 text-gray-200 px-3 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 mb-4"
            />
            {!closeOnly && (
              // Row 1442. The settle route records the payout with this reference and
              // refuses without one, so the field says so before the click rather than
              // after it. It is not marked optional here: on this arm a payout is what
              // the click records.
              <p className="text-xs text-gray-400 -mt-3 mb-4">
                The reference the transfer carries. A hand payout is recorded with it, and the route
                refuses to record one without it.
              </p>
            )}
            {confirming ? (
              <div className="rounded-lg border border-amber-600/50 bg-amber-950/30 p-4">
                <p className="text-sm text-amber-200 mb-3">
                  {closeOnly
                    ? "This closes the case as settled without a hand payout, because the order already reads as refunded. It does not send any money, and it cannot be undone from this screen."
                    : `This records that you paid ${amount} to the buyer by hand. It does not send any money, and it cannot be undone from this screen.`}
                </p>
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={settle}
                    disabled={posting || referenceMissing}
                    className="px-4 py-2 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-500 disabled:opacity-60 flex items-center gap-2"
                  >
                    {posting && <Loader2 className="animate-spin w-4 h-4" />}
                    {closeOnly ? "Yes, close the case" : "Yes, record the payout"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirming(false)}
                    disabled={posting}
                    className="px-4 py-2 rounded-md border border-gray-600 text-gray-300 hover:bg-gray-700"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              // On its own row: beside a wide optional field it read as that
              // field's submit button.
              <div>
                <button
                  type="button"
                  onClick={() => setConfirming(true)}
                  className="px-4 py-2 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-500"
                >
                  {closeOnly ? "Close without a hand payout" : "I paid this by hand"}
                </button>
              </div>
            )}
            {refusals.settle}
          </>
        )}


        {recorded && (
          <div className="text-sm text-green-400">
            <p className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4" /> {settledNote}
            </p>
            {/* The three things a person reconciles against a statement, on the screen
                together: the state word in the cell above, the figure beside it, and this.
                The form that collected it is gone once the payout lands, and without it the
                card reads paid, with an amount, and nothing to check the amount against. */}
            {recordedReference ? (
              <p className="mt-1 ml-6 text-gray-300">
                Reference: <span className="font-semibold text-gray-100">{recordedReference}</span>
              </p>
            ) : null}
          </div>
        )}
        {/* The order's own hand-refund memo, beside the case's payout sentence and not inside it:
            the row it comes from carries the order and no case, so it says what happened on this
            order, never that this case's claim was paid. `none` prints nothing - an ordinary hand
            settle writes no memo, and a screen that said so would turn the ordinary case into an
            accusation. */}
        {handPayoutMemo?.state === "recorded" && (
          <p className="mt-1 text-sm text-gray-300">
            A hand refund was recorded on this order: {handPayoutMemo.memo}
          </p>
        )}
        {handPayoutMemo?.state === "read_failed" && (
          <p className="mt-1 text-sm text-amber-300" role="status">
            What the provider said when this refund was paid by hand could not be read. Reload to try again.
          </p>
        )}
        {taken && (
          <p className="text-sm text-gray-300" role="status">
            Someone else settled this case while this page was open. Nothing was changed here.
          </p>
        )}
      </div>
    </section>
  );
}

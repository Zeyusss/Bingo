// What a buyer is told about a refund. The server records seven states, not the
// three this module used to list: an order carries "refunded", "pending",
// "manual", "manual_pending" and "disputed", and a case carries "failed" and
// "manual_settled" as well. Every one of them has a sentence, and the sentences
// live in @packages/utils/refund-copy so the page and the list cannot drift from
// each other. Each sentence is true of its state: "pending" means the payment
// provider has the refund and it has not settled, never that the money is back;
// "manual" says our team has been told, not that someone is working on it this
// minute; and "disputed" never promises a refund, because the bank is taking the
// money back.

import { formatEgp } from "@packages/utils/currency";
import { stateOf } from "@packages/utils/refund-in-flight";
import { providerRefusedRefund } from "@packages/utils/refund-refusal";

/**
 * The ledger's answer about who paid, read from the case route's response.
 *
 * The route sends it at the response root, beside `case` - `{ case, photos, events, ..., handPayoutRecorded }`
 * - and not inside the case document, because it is derived from the ledger rather than a column on the
 * row. Both buyer pages read it here rather than off `res.data.case`, which is where it is not: a page
 * that reads the case object gets `undefined` in every state, and `undefined` means "the read did not
 * answer", so the payer sentence was suppressed for every buyer including the ones the ledger recorded
 * (row 2653).
 *
 * Three answers, and an absent key is the third: `true`, `false`, or a lookup that did not answer.
 */
export const caseHandPayoutAnswer = (payload: unknown): boolean | undefined => {
  const answer = (payload as { handPayoutRecorded?: unknown } | null | undefined)?.handPayoutRecorded;
  return typeof answer === "boolean" ? answer : undefined;
};

/**
 * The figure that goes with that answer: what a person is recorded as having paid this case by hand,
 * in minor units, read from the same response root.
 *
 * Absent is the third answer here too. A failed lookup leaves the key off rather than sending 0, so
 * `undefined` means "nobody measured this" and a sentence that needs a figure falls back rather than
 * printing one nobody read. A 0 does arrive on a successful read that found no row, and this
 * answers `undefined` for it because a figure of nothing is not a figure to name - the boolean
 * beside it is what says whether a payout was recorded. Zero is not a possible *ledger* answer:
 * `case-decision.ts` refuses to write a `cod_settlement` row with `amountMinor <= 0`, so a payout
 * row that adds up to nothing is not a row this system writes.
 */
export const caseHandPayoutMinor = (payload: unknown): number | undefined => {
  const figure = (payload as { handPayoutRecordedMinor?: unknown } | null | undefined)?.handPayoutRecordedMinor;
  return typeof figure === "number" && Number.isFinite(figure) && figure > 0 ? figure : undefined;
};
import { refundOwedReading } from "@packages/utils/order-status";
import type { MoneyOutcome } from "@packages/utils/money-outcome";
import { isCashOnDelivery } from "@packages/utils/payment-method";
import type { MoneyFactState } from "@packages/utils/order-state";
import {
  CHARGEBACK_LOST_LINE,
  HELD_FOR_YOUR_CASE_LABEL,
  UNVERIFIED_CASE_HOLD,
  UNVERIFIED_DISPUTE_STAMP,
  WITH_OUR_TEAM_LABEL,
  handRefundOverPartialLine,
  noRefundSentence,
  partialRefundNote,
  refundedAmountSentence,
  refundLabelFor,
  refundedAmountUnrecordedSentence,
  refundLineFor,
  settledReachesTotal,
  type RefundState,
  PART_REFUND_STATE_SENTENCE,
  PART_REFUND_HAND_STATE_SENTENCE,
  PARTIAL_REFUND_UNCONFIRMED_LINE,
} from "@packages/utils/refund-copy";
import { refundSweepStopNamed } from "@packages/utils/refund-sweep";
import {
  KNOWN_REFUND_STATES,
  MONEY_BACK_STATES as MONEY_BACK_STATE_NAMES,
} from "./refund-status-list";


export type RefundStatus = RefundState;

type OrderRefund = {
  status?: string | null;
  refundStatus?: string | null;
  /**
   * The attempt record: the provider answered that it will not send this refund. Read only through
   * `providerRefusedRefund`, which pairs it with the status a refusal leaves behind, because the
   * stamp survives the money being paid back another way.
   */
  refundProviderRefusedAt?: unknown;
  /**
   * The same question the arm below asks, already answered by a caller that holds the whole row.
   *
   * `refundProviderRefusedAt` cannot travel into this object: the source pin in
   * `provider-refused-refund-reader.spec.ts` keeps every file but `refund-refusal.ts` off READING
   * the column - the writers and the Prisma selects that send it to a page are allowed, each with
   * its reason - so a caller whose facts are a projection carries the ANSWER instead. The order
   * headline is that caller - it asks `providerRefusedRefund(order)` on the full row and used to
   * fold the answer into `refundFailed`, which says only that something failed; the refusal is a
   * word of its own.
   */
  refundProviderRefused?: boolean;
  paymentMethod?: string | null;
  /**
   * How the money went back, when the server can say. A hand payout is cash
   * handed over at a counter: no statement will show it, and the card sentence's
   * waiting-time window is a promise nobody can keep. The window's words are not
   * spelled here: they live once, in `REFUND_WAITING_TIME`, and a spec counts them
   * across the source tree. Absent means the card wording, which is what every row
   * carried before this field existed.
   */
  refundMethod?: "card" | "cash" | null;
  /**
   * Money that actually went back to the buyer, in piastres, from the buyer's own
   * detail payload. Not `refundedMinor`: that counts a decision's commitment from the
   * moment the decision is made, before any payout moves.
   */
  refundSettledMinor?: number | null;
  /** What the buyer paid for the order, in EGP. The sentence quotes it as the whole. */
  total?: number | null;
  /**
   * The decision's commitment, in piastres, on the payloads that carry it. It is the other half of
   * the money the columns record: `refundSettledMinor` is what moved, this is what was promised and
   * may not have moved yet, and the money outcome reads them for different answers (`given_back`
   * against `owed`). Declared here because the refund facts object is this type, and a reader that
   * has to cast to see a field is a reader whose caller can drop the field with nothing red.
   */
  refundedMinor?: number | null;
  /**
   * The mark that says the columns cannot be priced: money moved and nobody knows how much. A
   * reader that treats the figures as clean is wrong by definition, so the field travels with them.
   */
  refundUnattributedAt?: Date | string | null;
  /**
   * The case's automatic refund failed. The order can still read Paid with no
   * refund status at all in that case, so this is the only thing on the payload
   * that can carry the line - it is not a fourth refund status.
   */
  refundFailed?: boolean | null;
  /**
   * Which refund-sweep guard has stopped the row being asked again, when one has. Read
   * from @packages/utils/refund-sweep on the server and sent to the buyer's page because
   * the three guards are columns the fold never sees: without it the page keeps promising
   * a retry on a row nobody asks about any more.
   */
  refundSweepStopped?: string | null;
  /**
   * The decision the order's case reached, when it reached one. A case decided
   * with no refund writes nothing on the order, so this is the only thing on the
   * payload that can carry the answer.
   */
  /**
   * The state the server folded from the order's own events, when the payload carries
   * one. The folded money state wins over the column below: the column is a projection
   * other writers also set (the cancel path, the day-old sweep, charge.refunded), while
   * the money state is read off the log, and when the two disagree the buyer must read
   * the log. The page's gate keeps the column line off the screen when the fold has a
   * money fact; this keeps the reader itself from answering with the column, so there
   * is one rule rather than two that have to agree.
   */
  state?: { moneyState?: string | null } | null;
  caseDecision?: {
    outcome?: string | null;
    decidedAt?: string | null;
    /**
     * Why the decision came out the way it did, from NO_REFUND_REASONS. Optional:
     * no decision screen exists yet, so most rows carry none, and the sentence is
     * then read exactly as it was before the vocabulary existed.
     */
    reasonCode?: string | null;
  } | null;
};

/**
 * The refund state to show a buyer, or null when there is nothing to say.
 *
 * A cash on delivery order never gets a refund line. Nothing was paid online,
 * and the dispute cancel path still records refundStatus "manual" for one
 * because the cash sits with the seller, so without this guard a cash buyer
 * reads a refund line about money they never sent. Do not remove it as
 * redundant: it is the only thing standing between that row and the buyer.
 */
/**
 * The folded money states that a buyer sentence exists for.
 *
 * `partly_refunded` is absent on purpose: the partial sentence needs both amounts and
 * is built by the status view, not by this reader, so a partial falls through to the
 * column rather than printing a full-refund sentence with the amount missing.
 *
 * Keyed on `MoneyFactState` and partial, so this is a list of named states rather than a
 * `Record<string, ...>`: a money state added to the fold and not decided here is a key that
 * still compiles, and a key that is not a money state at all is a compile error. The old
 * `Record<string, RefundStatus>` was neither - it accepted any string and silently answered
 * nothing for a state nobody had thought about, which is the shape that lets a new money
 * state reach the buyer's page as the column's word.
 */
const MONEY_STATE_TO_REFUND_STATE: Partial<Record<MoneyFactState, RefundStatus>> = {
  refund_pending: "pending",
  // The fold's hand window, mapped to the status that owns the hand words rather than to
  // "pending". Without this entry the state falls through to the column, which answers the same
  // word only while the column still carries it - and the row this cut is about is the one where
  // the log knows and the column is behind.
  manual_pending: "manual_pending",
  refund_manual: "manual",
  refunded: "refunded",
  disputed: "disputed",
  refund_unverified: "unverified",
};

/**
 * The refund state for a folded money state, or null when this reader has no sentence for it.
 *
 * The cast is the one place a string becomes a key: the value arrives from a row, so it can be
 * anything, and an unknown one answers null - which is the fall-through the caller already
 * depends on. What the type buys is the table: its keys are money states, and a key that is not
 * one is a compile error.
 */
const refundStateForMoneyState = (moneyState: string | null | undefined): RefundStatus | null =>
  moneyState ? (MONEY_STATE_TO_REFUND_STATE[moneyState as MoneyFactState] ?? null) : null;

export const refundStatusOf = (order: OrderRefund): RefundStatus | null => {
  if (isCashOnDelivery(order.paymentMethod)) return null;
  // A case decided that no refund is owed, so nothing about a refund may be said
  // on this order - whatever the row still carries. The row's status is written by
  // other writers (the cancel path, the day-old sweep, charge.refunded) and a
  // decision does not clear it, so without this a buyer could read "a refund is on
  // its way" beside the decision that refused it. The decision wins, here, once,
  // for the page and the list together.
  if (caseRefusedRefund(order)) return null;
  // The log first. Only the money states that have a buyer sentence are mapped: a
  // folded state this reader cannot voice falls through to the column rather than
  // inventing a word for it.
  const folded = refundStateForMoneyState(order.state?.moneyState);
  // A refusal is `manual` plus the stamp, and the two together are a state of their own: the
  // provider was asked and said no. `manual` alone cannot say that - it has three writers and two
  // of them never had a card in play - so the buyer read a sentence that sounded like a choice.
  //
  // This arm is not the column arm below with different words: the fold answers FIRST, so a row
  // that carries a projection folding to `manual` and the refusal column never reaches the column
  // arm at all. Deleting it leaves every other case green and sends exactly those rows back to the
  // `manual` sentence this cut exists to replace - `refund-refused-by-provider-says-so.spec.ts`
  // drives a row with both, so the deletion reds there.
  if (folded === "manual" && (providerRefusedRefund(order) || order.refundProviderRefused === true)) return "manual_refused";
  if (folded) return folded;
  // Trimmed, because this is where the column is read and every guard downstream assumes the
  // value it is given is one this list can hold. A status with whitespace is not an unknown state -
  // with a raw read it is NO state, and the membership test below answers null for it, so the row
  // falls through the refund chain and the buyer is shown the plain partial sentence: "200.00 EGP
  // of 500.00 EGP has been refunded", with nothing saying the remainder could not be read. That is
  // a confident money sentence over a column nobody could parse, which is worse than the missing
  // line this file's own comment worries about.
  const value = stateOf(order.refundStatus);
  if (!KNOWN_REFUND_STATES.includes(value)) return null;
  if (value === "manual" && (providerRefusedRefund(order) || order.refundProviderRefused === true)) return "manual_refused";
  // A refund can be recorded on an order that still reads Paid: a refund made
  // in the Stripe dashboard moves the money and only sets refundStatus, and the
  // buyer used to see "Paid" and a total they had already been given back. The
  // line belongs on the page whenever there is a refund to describe.
  return value as RefundStatus;
};

// Each line is a full sentence that stands on its own after the "Refund:" label.
// "pending" means the refund was not confirmed - the provider may not have it
// at all - so it must never read as money on its way, and it carries no deadline:
// the reconciliation job's own attempts move the age its escalation measures, so a
// day in the sentence would be a promise the job cannot keep.
export const refundLine = (
  status: RefundStatus,
  method?: "card" | "cash" | null,
  facts: { moneyBack?: boolean } = {},
): string => refundLineFor(status, method, facts);

/**
 * The line for a refund that failed at the provider while the order still reads
 * Paid, or null when there is no failure to report. The failure has two sources - a
 * case whose automatic refund failed, and a provider that refused this order's
 * refund - and both reach this function through `refundFailed`
 * (`order-headline-for-order.ts` derives it from the case's status or the refusal
 * stamp). Neither is the order's own `refundStatus`: no door writes "failed" on an
 * order - the one writer of that value records it on the case row, in `decideCase`'s
 * failure path - so a reader looking for it on an order will not find one, and this
 * sentence does not send them looking.
 */
export const refundFailedLine = (order: OrderRefund): string | null =>
  order.refundFailed === true
    ? refundLineFor("failed")
    : null;

/**
 * Whether a case on this order decided that no refund is owed.
 *
 * Read by refundStatusOf, so the precedence is decided in one place rather than
 * in each screen: a page and a list that answer this differently is exactly how a
 * buyer ends up with two stories about one order.
 */
export const caseRefusedRefund = (order: OrderRefund): boolean =>
  order.caseDecision?.outcome === "no_refund";

/**
 * What the buyer is told on the order page when their case decided no refund.
 *
 * The decision notification already says "Your case was reviewed and decided with
 * no refund. It is on your order page." - and until this line existed the page
 * said nothing at all, so the promise was false. The second sentence gives them a
 * way to raise anything else; the route it names is the app's own contact page,
 * because the product publishes no support address.
 */
export const caseRefusedLine = (order: OrderRefund): string | null =>
  // The sentence, and the reason's clause when the decision recorded one, come from
  // the shared copy module so the case page cannot describe the same decision in
  // other words. With no reason the sentence is byte-identical to the one this page
  // shipped before the vocabulary existed.
  caseRefusedRefund(order) ? noRefundSentence(order.caseDecision?.reasonCode) : null;

/** The same fact, short, for the order list. */
export const caseRefusedLabel = (order: OrderRefund): string | null =>
  caseRefusedRefund(order) ? "No refund" : null;

/** A short label, for the order list. */
export const refundLabel = (status: RefundStatus): string => refundLabelFor(status);

/**
 * The refund words for one order, or null when there is nothing true to say about
 * a refund on it.
 *
 * Every surface that lists an order prints these words, from here, because two of
 * them deciding for themselves is how a buyer came to read two stories about one
 * payment on one screen: the orders table printed "Refund issued" for an order the
 * profile card's recent-orders row showed as delivered with nothing said about the
 * money.
 *
 * The precedence is not decided here any more: it is `refundViewOf`'s, so the list
 * and the order page cannot answer the same row differently. This function is the
 * label half of that one answer.
 */
/**
 * The word to print instead of "Paid" when the refund view speaks for the money, or null when
 * the column's own word is the right one.
 *
 * "Paid" is a claim about where the money is, and a refund view that says it came back, is
 * owed or cannot be confirmed contradicts it. The same rule holds on every surface that
 * prints the column beside a refund line - the order page and the orders list - which is why
 * it lives here and not in either of them: two copies of a rule drift the same way two copies
 * of a vocabulary do.
 *
 * Two things it deliberately does not replace:
 * - A status that is not "Paid". "Cancelled" is a fact about the order and the refund line
 *   under it is a second fact, not a second answer to the same question.
 * - A failed refund. The money did not move, "Paid" is still true, and the attempt has its
 *   own line saying what went wrong.
 */
export const refundWordInsteadOfPaid = (
  order: OrderRefund,
  columnWord: string | null | undefined,
): string | null => {
  if (columnWord !== "Paid") return null;
  const view = refundViewOf(order);
  const speaks = view.kind === "settled" || (view.kind === "status" && view.status !== "failed");
  return speaks ? view.label : null;
};

/**
 * The word the seller's payments table prints for a row, which is not the collection status.
 *
 * The column used to print `status`, so a fully refunded row, a row whose refund the provider
 * has not confirmed and a row holding a refund nobody priced all read a green "Paid" - while
 * the pill above the table counted exactly those rows as things the seller has to know about.
 * One screen, two answers about one row.
 *
 * The two states the pill names in its own words get their own words here, because the
 * buyer-facing labels do not fit a seller's screen: `unverified` reads "Checking your refund"
 * in the buyer's copy, and "your" on the seller's table reads as the seller's own money coming
 * back. Everything else is `refundWordInsteadOfPaid`, so the row and the buyer's order page
 * cannot disagree about a refund that settled, and a row with nothing to say keeps the word
 * the collection status gives it.
 */
export const sellerPaymentWordOf = (
  order: OrderRefund & {
    status?: string | null;
    total?: number | null;
    refundOwedMinor?: number | null;
    refundSettledMinor?: number | null;
    refundSettledBaseMinor?: number | null;
  },
): string => {
  const owed = refundOwedReading(order);
  if (owed.kind === "verifying") return "Refund not confirmed";
  if (owed.kind === "unpriced") {
    // The pill names the state of the refund, never the missing cap. It used to read "Refund
    // amount not recorded", which is a statement about the cap - and it sat two columns from a
    // Refunded figure, so a row printing "Refunded 150.00 EGP" carried a pill saying no amount
    // was recorded. The amount's absence belongs to the Owed back column, which says so in its
    // own words; this cell says whether a refund is still in the air. It is not "Paid" either:
    // a row here has a refund outstanding, and a green Paid on it is the defect this word was
    // introduced to fix.
    return String(order.refundStatus ?? "") === "failed" ? "Refund failed" : "Refund pending";
  }
  return refundWordInsteadOfPaid(order, order.status) ?? order.status ?? "";
};

export const refundWordsFor = (order: OrderRefund): string | null => {
  const view = refundViewOf(order);
  return view.kind === "silent" ? null : view.label;
};

/**
 * How much of a paid order's money has come back, in EGP, or null.
 *
 * The gap this fills: a partial refund leaves the order reading Paid with no refund
 * status, so `refundStatusOf` answers null and the page printed a total and no money
 * line at all while part of that money was already back with the buyer.
 *
 * `refundSettledMinor`, not `refundedMinor`: the committed figure counts a decision's
 * reservation from the moment the decision is made, so it can be non-zero while
 * nothing has moved - and this sentence says money came back. The buyer's payloads
 * carry the settled figure only (ORDER_BUYER_REFUND_VIEW in the order service).
 *
 * Null in the three cases where the sentence would be wrong or would duplicate one
 * already on the page: a cash order (nothing was sent online), a row the seven states
 * describe (that sentence owns the slot), and a case that refused the refund (the
 * refusal line is the row's answer, and a money line beside it reads as a second
 * outcome on the same order).
 */
export const partialRefundOf = (order: OrderRefund): number | null => {
  if (isCashOnDelivery(order.paymentMethod)) return null;
  if (refundStatusOf(order) !== null) return null;
  if (caseRefusedLine(order) !== null) return null;
  const settled = Number(order.refundSettledMinor ?? 0);
  if (!Number.isFinite(settled) || settled <= 0) return null;
  // The payload counts piastres and the page prints EGP. Rounding to the piastre keeps
  // a stray float off a money line, the rule order-payment-summary's toEgp uses.
  const amount = Math.round(settled) / 100;
  // A settled figure at the order's total is not part of it: "500.00 EGP of 500.00 EGP
  // has been refunded" is arithmetic on a money line. The allocation path that splits one
  // provider refund across orders promotes such an order to "refunded" itself
  // (orders.ts:2559-2582, gated on addedMinor > 0 and every refund id settled), so the
  // shape that reaches here is the marker-only allocation, whose figure is a case's
  // reservation and whose status the writer deliberately leaves to the case
  // (orders.ts:2553-2558). That row needs a whole-order sentence this page does not
  // have; until it does, silence is better than a fraction that adds up to one.
  // A total that is missing or zero cannot support "X of Y": the sentence would read
  // "X of 0 has been refunded". Unreachable through ORDER_LINE_VIEW today, because total is
  // in the buyer's projection, but a payload without it must not become arithmetic.
  const total = Number(order.total ?? 0);
  if (!Number.isFinite(total) || total <= 0) return null;
  if (amount >= total) return null;
  return amount;
};

/**
 * The short label for a list row whose order has money back. Beside `caseRefusedLabel`'s
 * "No refund" and the states' own labels, because a list that says "Paid" for an order
 * whose detail page shows money back is two stories about one payment - the same defect
 * `refundWordsFor` was written to stop.
 */
export const partialRefundLabel = "Partially refunded";

/**
 * Everything a screen needs to describe one order's money, decided once.
 *
 * The chain this replaces asked four questions in four places - is it cash, does
 * the status say something, is there a partial figure, did the automatic refund
 * fail - and each of the four decided for itself which column was the truth. That
 * is how the same row could print "Paid" on the page and a refund label in the
 * list, and how a row whose settled figure reached the order's total with no status
 * at all printed nothing anywhere while the money had gone back.
 *
 * So: one answer, three sources, in this order.
 *
 * 1. The case's refusal, unless a settled amount proves money went back. A stale
 *    status alone cannot replace the decision. This comes before the cash guard so
 *    a cash row can still show its decision or the amount actually paid back.
 * 2. Cash silence. A cash order gets no sentence about money moving: nothing went
 *    through the platform, and the refundStatus a cancel path writes for one
 *    describes cash the seller is holding.
 * 3. The settled figure, when it reaches the order's total. Money that moved is the
 *    strongest fact the row carries, so it outranks a status that says the money has
 *    not come back - which is the other half of this defect: a row can hold
 *    manual_pending beside a settled figure at its total, and "the money is still
 *    owed to you" printed over the full amount coming back is a sentence contradicting
 *    the figure next to it. "disputed" is deliberately not overridden: that sentence
 *    is the bank's decision about the payment, not ours about a refund, and promising a
 *    refund over a clawback is the one thing the copy module forbids outright.
 * 3. The status, then the partial figure, then a failed automatic refund, then
 *    silence.
 */
export type RefundView =
  | { kind: "silent" }
  | { kind: "refused"; label: string; line: string; caveat: string | null }
  | {
      kind: "status";
      status: RefundStatus;
      label: string;
      line: string;
      caveat: string | null;
      /**
       * The same fact as a state, when the row's status describes money that has not arrived yet.
       * Only the hand-payout partial sets it: the same row prints "Refund owed" in its money block,
       * so its status line cannot say the refund arrived (row 2271).
       */
      stateLine?: string;
    }
  | { kind: "settled"; label: string; line: string; replacesRefusal?: true }
  | {
      kind: "partial";
      label: string;
      amount: number;
      caveat: string | null;
      /**
       * The waiting-time line under the sentence, or null when there is no statement to wait
       * for: a hand payout never shows on one, and promising a window for it is a promise
       * nobody can keep.
       */
      note: string | null;
      replacesRefusal?: true;
      line: string | null;
      /**
       * The same fact as a state, for a surface that prints the figures itself. Both forms come
       * from here so no screen has to compose one: a page that wrote its own short sentence would
       * be the second vocabulary this module exists to prevent (row 2271).
       */
      stateLine: string;
    }
  | { kind: "failed"; label: string; line: string };

/**
 * How the money went back, for the sentence that has to name a route.
 *
 * `refundMethod` is written by one path only (the buyer's detail payload, from the
 * ledger row it found), so on most rows it is absent - and absent used to fall
 * through `refundLine`'s parameter default onto the card wording, which promises
 * five to ten business days on a statement. A row whose money was handed over in
 * cash cannot inherit that promise by omission, so the default is written here
 * rather than left to the callee, and a row the payload does mark as hand-paid keeps
 * the sentence that describes cash in hand.
 */
const refundMethodOf = (order: OrderRefund): "card" | "cash" =>
  order.refundMethod === "cash" ? "cash" : "card";

/**
 * Whether the settled figure reaches the order's total, i.e. all of it came back.
 *
 * The arithmetic lives in the package (`settledReachesTotal`), because the order page's money
 * block asks the same question and a second copy here is how the two came to answer it
 * differently. What is not shared is the input: this reader is given the row's settled figure
 * alone, while the block is given the larger of the fold's figure and the row's, and the block
 * also answers "whole" when there is no figure or no total to compare, where this rule refuses
 * to claim a whole nobody stated. This wrapper only names the order's two fields.
 */
const settledInFull = (order: OrderRefund): boolean =>
  // The mark outranks the figure. `refundUnattributedAt` says money moved and the row cannot say
  // how much, so a settled figure beside it is a number nobody can price: read as the whole it
  // printed "The refund is complete" over a movement no one had confirmed. The mark exists to stop
  // exactly that, and this is the comparison every completion sentence is built from.
  order.refundUnattributedAt ? false : settledReachesTotal(order.refundSettledMinor, order.total);

/** The statuses whose sentence says the money is back. */
export const MONEY_BACK_STATES: readonly RefundStatus[] = MONEY_BACK_STATE_NAMES as readonly RefundStatus[];



/**
 * The states whose sentence says the money has not come back. A settled figure at
 * the total contradicts every one of them, and the figure is the fact that moved.
 *
 * "refunded" and "manual_settled" are absent because they already say the money is
 * back; "disputed" is absent on purpose - see the type's note.
 */
const MONEY_NOT_BACK_STATES: readonly RefundStatus[] = [
  "pending",
  "manual",
  "manual_pending",
  "unverified",
  "failed",
];

/** The statuses whose sentence promises a person will pay the rest by hand. */
const HAND_PAYOUT_STATES: readonly RefundStatus[] = ["manual", "manual_pending"];

/**
 * The money the order's record says has already come back, when that is a part of the payment
 * rather than all of it.
 *
 * Two sources, because one of them is empty on the shape this exists for. The settled marker is
 * the money that actually moved, and it is the figure the sentence may quote. A `refund_settled`
 * event older than `amountMinor` carries no figure, so the fold says `partly_refunded` while the
 * marker is zero: the amount is unknown, not nothing, and the sentence must say so without
 * printing a zero the provider never reported (`partialRefundWithoutAmount`'s own rule).
 *
 * Null when the record shows no part at all, and null when the whole payment came back - the
 * arm above answers that shape, and "500.00 of 500.00" is arithmetic on a money line.
 */
const partAlreadyBack = (
  order: OrderRefund,
): { settledMinor: number; totalMinor: number } | null => {
  const totalMinor = Math.round(Number(order.total ?? 0) * 100);
  if (!Number.isFinite(totalMinor) || totalMinor <= 0) return null;
  const settledMinor = Math.round(Number(order.refundSettledMinor ?? 0));
  if (Number.isFinite(settledMinor) && settledMinor > 0 && settledMinor < totalMinor) {
    return { settledMinor, totalMinor };
  }
  if (order.state?.moneyState === "partly_refunded") return { settledMinor: 0, totalMinor };
  return null;
};

/**
 * The statuses whose own line already says the attempt failed, so the caveat under it
 * would be that fact in a second voice.
 *
 * `manual_refused` is derived rather than stored (`refundStatusOf` folds a `manual` row
 * whose provider refused the refund into it), and its line is the refusal itself: the
 * attempt was made and the provider would not send the money. "The automatic refund did
 * not go through" is strictly less than that, which is why printing it underneath is
 * repetition rather than detail.
 *
 * A list rather than a comparison inside the guard, for the reason the copy module gives
 * about word lists: a state added later that also reports the failure is a decision
 * someone has to make here, in one place, rather than a condition they have to notice.
 */
const STATES_THAT_SAY_THE_FAILURE: readonly RefundStatus[] = ["manual_refused"];

/**
 * The second Refund paragraph a row can carry: an automatic refund that failed to
 * record while the line above says something else about the money.
 *
 * It is decided here, with the line, because the two have to agree: it is suppressed
 * on the two states that already say the failure (the buyer would read the same
 * sentence twice) and on the one state whose own sentence forbids it (a chargeback,
 * where "our team will settle it with you directly" invites a hand payout on top of a
 * clawback). A row whose money already came back gets none either: the failure
 * sentence says nothing has come back on the payment method, and on a settled row
 * that would be false.
 *
 * And it is suppressed on the states whose own line reports the failed attempt in its
 * own words - see STATES_THAT_SAY_THE_FAILURE. That is a different reason from the two
 * above: not that the sentence is forbidden or that the money came back, but that the
 * line is already the whole of the news. On `manual_refused` the buyer read "We tried
 * to send your refund back to your payment provider and it was refused..." and then,
 * one paragraph under it, "The automatic refund did not go through..." - the same fact
 * twice, and the second one promising a contact the product does not make.
 */
const failureCaveat = (order: OrderRefund, status: RefundStatus | null): string | null =>
  order.refundFailed === true &&
  status !== "failed" &&
  status !== "disputed" &&
  !(status !== null && STATES_THAT_SAY_THE_FAILURE.includes(status))
    ? refundLineFor("failed")
    : null;

/** The caveat a view carries, or null. Kept beside the type so a caller that only
 * wants the second paragraph does not have to switch on the kind. */
export const refundCaveatOf = (view: RefundView): string | null =>
  "caveat" in view ? view.caveat : null;

const settledView = (order: OrderRefund): RefundView => ({
  kind: "settled",
  label: refundLabelFor("refunded"),
  // This view is only built when a settled figure reaches the order's total, so the record
  // holds the completion and the sentence says so.
  line: refundLineFor("refunded", refundMethodOf(order), { moneyBack: true }),
});

/**
 * The same completion for a payout a person made. The money moved; it did not move through the
 * buyer's payment method, so the sentence says who paid it rather than naming a card route the
 * handover never took. Built from the state that owns those words (`manual_settled`) rather than by
 * passing a method into the card arm, because the record does not hold which rail the person used -
 * a transfer and a cash handover read the same here, and the sentence is written to be true of both.
 */
const handSettledView = (order: OrderRefund): RefundView => ({
  kind: "settled",
  label: refundLabelFor("manual_settled"),
  line: refundLineFor("manual_settled", refundMethodOf(order), { moneyBack: true }),
});

export const refundViewOf = (
  order: OrderRefund,
  opts: {
    /**
     * Where the buyer's money is, from moneyOutcomeOf. Passed in by the order card, which
     * computes it once for the stage line, this sentence and the figures. Without it this
     * reader keeps its own reading of the sweep's stop, which is what the orders list uses.
     */
    moneyOutcome?: MoneyOutcome;
    /**
     * The window the fold cannot carry: the refund has been handed to a person to pay and the money
     * is still owed. Both windows read `refund_pending` in the log and `manual_pending` on the row,
     * and the settled figure does not settle which one this is - a hand payout is recorded as owed
     * while the figure it will be paid at sits on the order. Passed in by the page, which reads it
     * once for the sentence, the figure and the status view.
     */
    refundHandPaid?: boolean;
  } = {}
): RefundView => {
  const refused = caseRefusedLine(order);
  if (refused !== null) {
    const settled = Math.round(Number(order.refundSettledMinor ?? 0));
    if (Number.isFinite(settled) && settled > 0) {
      const amount = settled / 100;
      if (settledInFull(order)) {
        return {
          kind: "settled",
          label: refundLabelFor("refunded"),
          line: refundedAmountSentence(formatEgp(amount)),
          replacesRefusal: true,
        };
      }
      // The confirmed amount is the whole answer on this row. The usual partial
      // refund can still carry a statement window; this replacement must stay one line.
      const hasTotal = Number.isFinite(order.total) && Number(order.total) > 0;
      return {
        kind: "partial",
        label: hasTotal
          ? partialRefundLabel
          : refundLabelFor("refunded"),
        amount,
        stateLine: PART_REFUND_STATE_SENTENCE,
        line: hasTotal ? null : refundedAmountSentence(formatEgp(amount)),
        note: null,
        caveat: null,
        replacesRefusal: true,
      };
    }
    return { kind: "refused", label: "No refund", line: refused, caveat: failureCaveat(order, null) };
  }
  // A cash order gets no sentence about money moving from this module: nothing was
  // paid through the platform, and the refundStatus a cancel path writes for one
  // describes cash the seller is holding. `partialRefundOf` refuses those rows for
  // the same reason, from the same guard.
  if (isCashOnDelivery(order.paymentMethod)) return { kind: "silent" };
  const status = refundStatusOf(order);
  const inFull = settledInFull(order);
  // The figure that moved outranks a status saying it did not. This is the row that
  // held manual_pending with the settled figure at its total: the status sentence
  // said the money was still owed and the figure beside it said all of it was back.
  //
  // A hand payout takes the same rule and its own words. It used to be the exception - the settled
  // column on a `manual_pending` row was read as the amount a person had yet to pay, so the owed
  // sentence was kept - and that reading is the one this row reverses: the column is money that came
  // back to the buyer, unanimously across the writers (order service orders.ts:4354-4357,
  // packages/utils/order-status.ts:458), and a status still reading manual_pending is a field the
  // platform has not flipped rather than evidence the money stayed put. A row whose column reaches the
  // total has had its money returned, and the sentence has to say so.
  //
  // The hand sentence rather than `settledView`'s: nothing went back through the buyer's payment
  // method on this row, a person paid it, and the settled view's card wording would describe a route
  // this payout never took. Same completion, said in the words that are true of the handover.
  if (inFull && status !== null && MONEY_NOT_BACK_STATES.includes(status)) {
    return opts.refundHandPaid === true ? handSettledView(order) : settledView(order);
  }
  // The bank has answered, and that outranks whatever the refund status still says: a lost
  // chargeback keeps whatever status it had, and "disputed" covers an open dispute and a lost
  // one alike, so the status cannot be what selects the sentence here. The loss is the fact -
  // the caller's money outcome, or the sweep's stop token - and this arm is above the status
  // branch because the loss sentence is the completed one and the status sentence is the
  // in-progress one. Below the branch, a row whose status is "disputed" would print "is
  // taking this back" over a loss the bank had already decided.
  if (
    opts.moneyOutcome?.kind === "taken_back_by_bank" ||
    refundSweepStopNamed(order.refundSweepStopped) === "chargebackLoss"
  ) {
    return {
      kind: "status",
      status: "disputed",
      label: refundLabelFor("disputed"),
      line: CHARGEBACK_LOST_LINE,
      caveat: failureCaveat(order, "disputed"),
    };
  }
  // A hand payout queued over a record that says part of the money already came back.
  //
  // The hand-payout sentence is a whole-order sentence - "The automatic refund did not go
  // through. It is still owed" - and over a record whose log holds a settled partial refund the
  // first clause is false for the money that did go back and the second reads as the whole
  // payment. The row is reachable: a cancel on a partly refunded order wrote "manual" before the
  // cancel route refused that shape, and a sweep that gives up on a pending refund writes
  // "manual" over whatever the settled marker already says (row 1981: the buyer was told the
  // automatic refund failed at the moment one settled). The line names the part and the rest.
  //
  // Two shapes and one sentence builder, because the amount is not always recorded: a
  // `refund_settled` event older than `amountMinor` folds to `partly_refunded` with no figure,
  // and the sentence then says the part came back without inventing an amount - the split
  // `partialRefundSentence`/`partialRefundWithoutAmount` already make on the money line.
  if (status !== null && HAND_PAYOUT_STATES.includes(status)) {
    const part = partAlreadyBack(order);
    if (part) {
      return {
        kind: "status",
        status,
        label: refundLabelFor(status),
        line: handRefundOverPartialLine(
          part.settledMinor > 0 ? formatEgp(part.settledMinor / 100) : null,
          formatEgp(part.totalMinor / 100),
        ),
        caveat: failureCaveat(order, status),
        // The status line for a surface that prints the figures itself: this row's money block
        // labels its figure "Refund owed", so the line says the part is paid back by hand rather
        // than claiming the money arrived.
        stateLine: PART_REFUND_HAND_STATE_SENTENCE,
      };
    }
  }
  // A status saying the money came back over a settled figure that is short of the total is a
  // part, and the sentence has to say how much came back rather than "it has been issued".
  // The money block labels its figure by the same rule - the settled amount outranks the status
  // word - so without this arm the block kept "Total Paid 500.00 EGP" under a sentence about the
  // whole refund: two answers to one question inside one block. The two surfaces share the rule
  // and not a value: the buyer's figure is what came back, and the admin panel's is what is left
  // to pay, which are the same number only when nothing was decided. The row is reachable: a
  // case that settles part of an order writes "refunded" with the payout as the settled marker
  // (case-decision.ts:1050).
  if (status !== null && MONEY_BACK_STATES.includes(status) && !inFull) {
    const settled = Math.round(Number(order.refundSettledMinor ?? 0));
    const totalMinor = Math.round(Number(order.total ?? 0) * 100);
    // `!inFull` already excludes a figure at the total, so this asks only whether there is a
    // figure and a total to be a part of.
    if (settled > 0 && totalMinor > 0) {
      return {
        kind: "partial",
        label: partialRefundLabel,
        amount: settled / 100,
        stateLine: PART_REFUND_STATE_SENTENCE,
        line: null,
        caveat: failureCaveat(order, null),
        // The waiting-time line is about a statement. A hand payout - cash in hand, or a
        // settle by our team rather than through the provider - never shows on one, so it
        // carries no window. The same guard the whole-order sentences use (refundMethodOf),
        // applied to the second paragraph.
        note:
          status === "manual_settled" || refundMethodOf(order) === "cash"
            ? null
            : partialRefundNote,
      };
    }
  }
  if (status) {
    // A row the sweep will not ask again, still reading unverified. The retry sentence is a
    // promise nobody keeps on it, and every existing sentence is false there: "pending"
    // promises we are still watching, "manual" promises a hand payout that on an unread
    // provider is the double pay this state exists to prevent. So the sentence is chosen by
    // the guard that stopped the sweep, from the same module the sweep reads.
    // Both statuses the sweep asks about, because its where is
    // refundStatus in ["pending", "unverified"] under the same three guards: a pending row
    // stopped by a stamp, a case hold or a loss is skipped exactly like an unverified one,
    // and its sentence says "we are still watching it", which the guard falsifies.
    if (status === "unverified" || status === "pending") {
      // The page is given the stop itself, computed on the server by the same module the
      // sweep's guards are pinned to, rather than the four columns behind it.
      const stoppedBy = refundSweepStopNamed(order.refundSweepStopped);
      // The provider answered on a loss row: the bank took the money back, and the disputed
      // sentence already says exactly that. No new words for a fact we have a sentence for.
      // The loss itself is handled above this branch, where it outranks the status; this arm
      // keeps the stop token it reads here for the row the caller gave no outcome for.
      if (stoppedBy === "chargebackLoss") {
        return {
          kind: "status",
          status: "disputed",
          label: refundLabelFor("disputed"),
          line: CHARGEBACK_LOST_LINE,
          caveat: failureCaveat(order, "disputed"),
        };
      }
      // One sentence per cause, because the token names the cause. A case hold is the
      // buyer's own case and says nothing about the provider; the stamp is the row where
      // nobody knows yet, so its sentence claims no cause at all.
      if (stoppedBy === "caseHold") {
        return {
          kind: "status",
          status,
          label: HELD_FOR_YOUR_CASE_LABEL,
          line: UNVERIFIED_CASE_HOLD,
          caveat: failureCaveat(order, status),
        };
      }
      if (stoppedBy === "disputeStamp") {
        return {
          kind: "status",
          status,
          label: WITH_OUR_TEAM_LABEL,
          line: UNVERIFIED_DISPUTE_STAMP,
          caveat: failureCaveat(order, status),
        };
      }
    }
    // A settled part under an unread provider: the fold knows part of the money came back, the
    // column says nobody could ask the provider about the rest. The retry sentence is false on
    // that row twice over - there is no retry to promise the remainder, and the figure it would
    // sit above says part of the refund already happened - so the row says the one fact it has
    // about the remainder and lets the fold print the settled sentence and the window under it
    // (order-state.ts, the partly_refunded arm, which takes the same column as `refundUnconfirmed`).
    //
    // Below the three stop arms on purpose: those sentences say why the check stopped, which is a
    // narrower fact than this one, and their rows are pinned by their own cases.
    //
    // Scoped to the fold's own `partly_refunded`: a row with no log and a settled figure in its
    // column is a different presentation, cut and pinned elsewhere (order-page-outstanding-figure),
    // and it prints the remainder under its own label. This arm is about the row the fold already
    // describes as part-refunded.
    if (status === "unverified" && order.state?.moneyState === "partly_refunded") {
      return {
        kind: "status",
        status,
        label: partialRefundLabel,
        line: PARTIAL_REFUND_UNCONFIRMED_LINE,
        caveat: failureCaveat(order, status),
      };
    }
    // A hand payout queued on an order whose log still reads `refund_pending`. The fold has one
    // money state for both windows - a refund the provider is completing and a refund the queue
    // has taken over - so the status resolved above is "pending" and the sentence under it
    // promises a provider check nobody is making on this row. The fact that separates them is the
    // row's own `refundStatus`, which the log never sees and the caller passes as
    // `refundHandPaid`. The words are the hand states' own, from `refundLineFor`: nothing new is
    // written here, and the label moves with them, because "Refund pending" over a payout a person
    // makes is the same wrong claim one line up.
    if (opts.refundHandPaid === true && status === "pending") {
      // Part of the money already back, the rest to be paid by hand: the same shape the hand states
      // answer above, reached from the fold's `refund_pending` instead of from the row's own word.
      // The whole-order sentence would say all of it is still owed over a figure that says some of
      // it came back, which is the contradiction the arm above exists to remove.
      const part = partAlreadyBack(order);
      if (part) {
        return {
          kind: "status",
          status: "manual_pending",
          label: refundLabelFor("manual_pending"),
          line: handRefundOverPartialLine(
            part.settledMinor > 0 ? formatEgp(part.settledMinor / 100) : null,
            formatEgp(part.totalMinor / 100),
          ),
          caveat: failureCaveat(order, "manual_pending"),
          stateLine: PART_REFUND_HAND_STATE_SENTENCE,
        };
      }
      return {
        kind: "status",
        status: "manual_pending",
        label: refundLabelFor("manual_pending"),
        line: refundLineFor("manual_pending"),
        caveat: failureCaveat(order, "manual_pending"),
      };
    }
    return {
      kind: "status",
      status,
      // The label is the record's status word and stays that whatever the figure says: "Refund
      // issued" is what the column means, and a label that softened it would contradict the
      // record beside it. The line answers a different question - what is true about the money -
      // so on the arm where the column says issued and no figure sizes it, the line says so
      // rather than borrowing either the completion sentence or the processing one.
      label: refundLabelFor(status),
      line:
        status === "refunded"
          ? inFull
            ? refundLineFor("refunded", refundMethodOf(order), { moneyBack: true })
            : refundMethodOf(order) === "cash"
              ? refundLineFor("refunded", "cash")
              : refundedAmountUnrecordedSentence()
          : refundLine(status, refundMethodOf(order)),
      caveat: failureCaveat(order, status),
    };
  }
  // No status at all and the figure at the total: the shape two writers leave behind
  // - the CASE_MOVED recovery, which writes the money and the settled marker with no
  // status, and the admin clear of an unattributed refund, which writes the figure
  // and no marker until a later named refund lifts it. Before this arm the page said
  // nothing about that money at all.
  if (inFull) return settledView(order);
  const partial = partialRefundOf(order);
  if (partial !== null) {
    return {
      kind: "partial",
      label: partialRefundLabel,
      amount: partial,
      stateLine: PART_REFUND_STATE_SENTENCE,
      line: null,
      caveat: failureCaveat(order, null),
      note: refundMethodOf(order) === "cash" ? null : partialRefundNote,
    };
  }
  if (order.refundFailed === true) {
    return { kind: "failed", label: refundLabelFor("failed"), line: refundLineFor("failed") };
  }
  return { kind: "silent" };
};

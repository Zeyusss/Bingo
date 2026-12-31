import {
  UNVERIFIED_CASE_HOLD,
  UNVERIFIED_DISPUTE_STAMP,
  handRefundOverPartialLine,
  partialRefundIssuedNote,
  partialRefundNote,
  PARTIAL_REFUND_UNCONFIRMED_LINE,
  partialRefundSentence,
  partialRefundWithoutAmount,
  refundLineFor, CHARGEBACK_LOST_LINE,
} from "./refund-copy";
import { refundSweepStopNamed } from "./refund-sweep";
import { formatEgp, toMinorUnits } from "./currency";

// What an order's events add up to, as one pure function.
//
// The order's own record is `order_events`, append-only, one row per fact
// (apps/order-service/src/utils/order-events.ts writes it). The columns a screen
// reads today - `orders.status`, `orders.deliveryStatus` - are the projection of
// those rows. This file is the projection's definition, and the only one: the
// writer asks it nothing (it writes what the caller's transition says), and the
// nightly replay check (scripts/order-events-replay.ts) asks it everything.
//
// Why that split is honest rather than circular: the writer records the FACT
// (this order was cancelled by the buyer, this parcel was handed to a carrier,
// this refund settled for 1,500 piastres). The fold below is the only place that
// says what a sequence of facts means for the columns. If a writer moves a column
// without a fact that justifies it, the replay check finds the row and names it -
// which is the whole reason the check exists, and why the projection cannot be
// allowed to describe itself in the event's payload.
//
// Cut 1 keeps the two legacy columns as the projection so no screen changes. The
// headline and the money state below are derived here and read by nothing yet;
// they are what cut 2 shows in the one status position he asked for.

/**
 * Every fact an order can record. A kind is a thing that happened, never a
 * status word: `cancelled` is a cancellation, not the string "Cancelled".
 */
export const ORDER_EVENT_KINDS = [
  // Before money
  "order_placed",
  "cod_placed",
  "payment_settled",
  "payment_abandoned",
  "payment_expired",
  // The order was closed because it could not be completed after the money was
  // taken; the refund is recorded by the refund events beside it.
  "completion_refused",
  // Closed without the delivery step moving: the webhook arms, the jobs, the
  // admin close and the refund drain all close an order this way today.
  "order_closed",
  // Cancelled by a person or by the platform, with the delivery step moving too.
  "cancelled",
  "cancellation_reverted",
  // The delivery step, one event per step
  "ordered",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
  "receipt_confirmed",
  // The delivery step moved back one place because the earlier step was wrong - a
  // mis-click, or goods that went back to the shop. It is its own kind rather than a
  // second "packed": the log has to say that a step was undone and not that the parcel
  // was packed twice, and the release clock reads the difference (a reversal clears the
  // delivery date, a forward step sets one).
  "delivery_reverted",
  // A problem, and what came of it
  "problem_reported",
  "dispute_resolved",
  "case_opened",
  "case_closed",
  "case_decided",
  // The money, after the sale
  "refund_committed",
  // The other direction of the commitment: the reservation came back off the order because the
  // payout it was made for is not happening, because part of it turned out to have moved already,
  // or because the queued refund was abandoned. It carries the movement it released, never the
  // figure it leaves, because the fold sums movements - an event carrying the resulting figure
  // would be added to the ones before it and state a number nobody wrote.
  "refund_released",
  "refund_settled",
  "refund_unsettled",
  "refund_failed",
  // The provider could not be read: not the same fact as a failed refund, and the
  // reason it has its own kind rather than a flag on refund_failed is that a replay
  // comparing two values against two facts cannot have one produce the other.
  "refund_unverified",
  // The order carries a refund the platform could not attribute: the payment's refunds do not add
  // up to what the orders on it were told, and the mark holds the order until a person records the
  // amount. It had no event until this cut, so the fact lived only on the column and the fold could
  // not carry it - the shape `refundOwedMinor` still has.
  "refund_unattributed",
  // The other half: a person recorded the amount, so the mark comes off. Two kinds rather than one
  // with a null payload, for the reason the settle pair above gives - a replay comparing two values
  // against two facts cannot have one produce the other.
  "refund_attributed",
  // The provider answered and the order refused the answer: the record write was
  // rejected, so the money moved and the columns do not say so. Its own kind because
  // neither of the two above is true - the refund did not fail and the provider was not
  // unreadable - and because a refusal a person has to settle by hand is exactly the
  // fact a reconciliation looks for.
  "refund_record_refused",
  "chargeback_opened",
  "chargeback_won",
  "chargeback_lost",
  // The writer's own marker, not a fact about the order: the row's `stateVersion` was behind
  // its log and the write moved it up to the log's next number before appending the fact it
  // was called for. It is a kind rather than a flag so the nightly read can count heals.
  "log_seq_healed",
] as const;

export type OrderEventKind = (typeof ORDER_EVENT_KINDS)[number];

/**
 * The kinds whose arm can end an order - the ones that write `wasCancelled` or the cancelled status.
 *
 * A reader that needs "did this event end the order" asks this list rather than keeping its own. It
 * is checked against `applyOrderEvent`'s arms in both directions by
 * `tests/unit/order-ending-writers.spec.ts`, which reads the switch rather than trusting this
 * comment: a kind that starts writing an ending reds until it is named here, and a kind named here
 * that stops writing one reds too.
 *
 * Two of these are conditional, and the condition is in the event's payload rather than in the kind:
 * `payment_expired` ends an order only when the money already came back, and `dispute_resolved` only
 * with `outcome: "cancelled"`. They are listed because a list of endings that omits the kinds which
 * end conditionally is the list that drifts.
 */
export const ORDER_ENDING_KINDS = [
  "cancelled",
  "completion_refused",
  "order_closed",
  "payment_expired",
  "dispute_resolved",
] as const;

export type OrderEventActor = "buyer" | "seller" | "admin" | "system" | "provider";

/**
 * Why a cancellation happened, when the writer recorded it (register row 2222).
 *
 * `actorType` answers who the fact belongs to and cannot answer this. Four `order_closed` writes
 * carry `actorType: "provider"` and only one of them is a payment that never completed: the
 * replaced-session claim and its reclaim close an order the buyer superseded, the
 * seller-unavailable claim closes one an operator blocked the shop out of, and Stripe's own
 * `intent-canceled` closes a payment that never landed. A reader given only "provider" cannot
 * tell an operator's decision from a buyer's second checkout from an abandoned one, and a penalty
 * query written against the actor would count all three the same way.
 *
 * Closed on purpose, and `isCancellationCause` is the guard: a writer that invents a fourth value
 * gets the generic sentence rather than a sentence about a cause this build does not understand.
 */
export const ORDER_CANCELLATION_CAUSES = [
  /** The buyer paid again in a newer checkout; the old session's intent was refunded. */
  "session_replaced",
  /** An operator blocked or deleted the shop, so the paid orders could not be fulfilled. */
  "shop_blocked",
  /** Stripe cancelled an intent that never completed: no money was taken. */
  "intent_cancelled",
  /**
   * A delivered cash order whose cash was never collected, closed by the seller or an operator
   * after the auto-confirm stopped taking it. The parcel arrived and the money did not, which is
   * why this is a close and not a cancellation of the sale.
   */
  "cod_uncollected",
] as const;

export type OrderCancellationCause = (typeof ORDER_CANCELLATION_CAUSES)[number];

/**
 * What a reader may conclude from each cause, so the vocabulary does not become a blame field.
 *
 * - `session_replaced` is the buyer's own doing: they paid again and the older session's intent
 *   went back. Nothing to attribute to the shop or to the platform.
 * - `shop_blocked` is **platform-initiated**: an operator blocked or deleted the shop, and the
 *   provider then refunded the orders it had taken. A query counting cancellations against a
 *   seller must exclude this one - the seller did nothing, and the row's `actorType: "provider"`
 *   names who executed the close, not who caused it. Nothing in the payload separates the party
 *   that acted from the party the row belongs to, so this line is the only thing that says it.
 * - `intent_cancelled` is a payment that never completed, on a checkout the buyer abandoned or the
 *   provider cancelled. No money moved and no party is at fault.
 *
 * - `cod_uncollected` is nobody's fault to attribute and everybody's to notice: a cash order was
 *   delivered, the buyer never confirmed and never paid, and a person closed it. The buyer owes
 *   nothing more and the seller was not paid; a query that counts these against a seller's
 *   fulfilment record is counting the cash that did not arrive, which is the fact the row exists
 *   to make countable.
 *
 * Anything else - no cause, or a cause this build does not know - may be concluded to say nothing
 * about who caused it.
 */

export const isCancellationCause = (value: unknown): value is OrderCancellationCause =>
  typeof value === "string" && (ORDER_CANCELLATION_CAUSES as readonly string[]).includes(value);

/**
 * Whether this stored event cancelled the order, by the rule the fold applies.
 *
 * The fold answers "cancelled" for more than one kind: `cancelled` itself, `completion_refused`,
 * `order_closed`, a `payment_expired` whose refund was already back, and a `dispute_resolved`
 * whose outcome is `cancelled` (`applyOrderEvent` below). Reading only `kind === "cancelled"`
 * for the actor, as the detail read did, answered null for the other four - and the dispute
 * resolution is the one that reaches a seller: it sets status and deliveryStatus to Cancelled
 * (`orders.ts`, `resolveDeliveryDispute`), so the seller's page drew its cancelled block from a
 * row whose only cancellation-shaped event was a `dispute_resolved`, and named nobody.
 *
 * Kept beside the fold so the two are read together; the spec beside it walks the fold's arms
 * and fails if this predicate and `applyOrderEvent` ever disagree.
 */
export const isCancellationEvent = (event: {
  kind: string;
  data?: Record<string, any> | null;
}): boolean => {
  const data = (event.data ?? {}) as Record<string, any>;
  switch (event.kind) {
    case "cancelled":
    case "completion_refused":
    case "order_closed":
      return true;
    case "payment_expired":
      return data.refundAlreadyBack === true;
    case "dispute_resolved":
      return data.outcome === "cancelled";
    default:
      return false;
  }
};

/**
 * Who cancelled, said to the seller (row 1431).
 *
 * The seller's order page tells them a cancelled order cannot move from that screen, and used to
 * stop there: a fact they could not act on and could not trace, because nothing on the page said
 * whether they had cancelled it, the buyer had, or the platform had. The caller reads the actor
 * off the cancellation event (`orders.ts`, the same field the buyer's page passes into
 * `orderStatusView`) and this module turns it into a sentence, so the two screens cannot describe
 * one cancellation in two ways.
 *
 * `seller` used to be the one actor in the type that nothing wrote: the cancel route requires the
 * order's owner unless it acts as an admin, and the seller's status control cannot reach Cancelled.
 * The uncollected-cash close (#1545) is the first writer, and it is the one shape where the seller
 * is the reader who knows what happened: the parcel arrived, the cash never did, and a person
 * ended the order. The cause decides that sentence, and an actor this file has never seen, or a
 * seller close with no cause on it, still falls to the generic one.
 *
 * `provider` needs more than the actor, because the provider's cancellations are not one story.
 * Four `order_closed` writes carry `actorType: "provider"`: the replaced-session claim and its
 * reclaim, the seller-unavailable claim, and Stripe's own `intent-canceled`. On the first three
 * the payment went through and the provider refunded it - or tried to, and the refund failed - and
 * only on `intent-canceled` did the payment never complete. Saying "the payment didn't go through"
 * to the seller of a refunded order would assert something false, which is worse than the generic
 * sentence it replaced, so the sentence branches on the money the event records in `refunded`:
 * true is money back, false is a refund that did not go through, and absent is a payment that
 * never completed. Three sentences, one per payload, and no sentence claiming more than the event
 * carries.
 */
export function sellerCancelledByLine(
  cancelledBy: OrderEventActor | null | undefined,
  /** The cancellation event's own `refunded`, when it recorded one. */
  cancelledRefunded?: boolean | null,
  /** The cancellation event's own cause, when it recorded one. */
  cancelledCause?: OrderCancellationCause | null
): string | null {
  switch (cancelledBy) {
    case "buyer":
      return "The buyer cancelled this order.";
    case "seller":
      // The uncollected-cash close, and the only writer of this actor. Its gate is what these
      // words may say: the parcel is at Delivered and the route refuses to move it, no payment
      // was ever taken (a cash order still Pending, with no refund state and no remittance
      // recorded), and the buyer was told the same thing. So the sentence states the three
      // facts the close wrote rather than the generic "cancelled", which on a delivered parcel
      // reads as though the delivery failed.
      return cancelledCause === "cod_uncollected"
        ? "You closed this order because the cash was never collected. The parcel was delivered, and nothing was charged."
        : "This order was cancelled.";
    case "admin":
      // An operator closing the same shape gets the same facts, in the third person the platform
      // speaks in everywhere else on this page.
      return cancelledCause === "cod_uncollected"
        ? "The platform closed this order because the cash was never collected. The parcel was delivered, and nothing was charged."
        : "The platform cancelled this order.";
    case "system":
      return "The platform cancelled this order.";
    case "provider": {
      // Two facts decide the sentence, because the four provider closes do not tell one story:
      // the cause says what happened, and the money says whether it was paid back. A cause this
      // build does not know falls through to the money-only sentences rather than inventing one.
      if (cancelledCause === "shop_blocked") {
        // An operator blocked or deleted the shop. The seller did nothing, so the sentence names
        // the platform: naming the shop would put a decision they did not make beside their name.
        return cancelledRefunded === false
          ? "The platform closed the shop, so this order was cancelled and the refund is still pending."
          : cancelledRefunded === true
            ? "The platform closed the shop, so this order was cancelled and the buyer was refunded."
            : "The platform closed the shop, so this order was cancelled.";
      }
      if (cancelledCause === "session_replaced") {
        return cancelledRefunded === false
          ? "A newer checkout replaced this order, and the refund is still pending."
          : cancelledRefunded === true
            ? "A newer checkout replaced this order, and the buyer was refunded."
            : "A newer checkout replaced this order, so it was cancelled.";
      }
      // `intent_cancelled`, and any provider close written before the cause existed.
      if (cancelledRefunded === true) {
        return "The payment provider cancelled this order, and the buyer was refunded.";
      }
      if (cancelledRefunded === false) {
        return "The payment provider cancelled this order, and the refund is still pending.";
      }
      return "The buyer's payment didn't go through, so this order was cancelled.";
    }
    case null:
    case undefined:
      return null;
    default:
      return "This order was cancelled.";
  }
}

/**
 * One stored row, in the shape the derivation needs. The service hands over the
 * Prisma row; the replay script hands over a projected one. Nothing else.
 */
export type StoredOrderEvent = {
  seq: number;
  kind: string;
  actorType?: string | null;
  at?: Date | string | null;
  data?: Record<string, any> | null;
};

/**
 * One fact the fold reads: a stored row, or the write that is about to become one.
 *
 * The fold reads `kind`, `actorType`, `at` and `data`. `seq` orders a log; it is not a
 * property of a single fact, so a writer that has not landed its row yet hands its event
 * over without inventing one. Every StoredOrderEvent is one of these.
 */
export type FoldableOrderEvent = Omit<StoredOrderEvent, "seq">;

/**
 * One event's instant as an ISO string, or null when the row carries none it can read.
 *
 * The log stores a Date from the writer and a string from a projected replay; both are the same
 * fact. Null is not "no instant" being invented into one: it is the fold refusing to put a clock
 * where the row has none.
 */
const instantOf = (at: Date | string | null | undefined): string | null => {
  if (at === null || at === undefined) return null;
  const instant = at instanceof Date ? at : new Date(at);
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
};

/** The money question, answered apart from the delivery question. */
/**
 * The money states that carry a fact about money having moved.
 *
 * One tuple, because the union is built from it: a state added here is in the union,
 * and a state in the union can only come from here. The list and the union used to be
 * written twice, which protected one direction only - a list entry that was not a
 * member was a compile error, while a member missing from the list was silent and
 * re-opened the very bug this list exists to prevent, for that state alone.
 */
export const MONEY_FACT_STATE_LIST = [
  "refund_pending",
  // The same money owed, on the other route: a hand payout the queue is paying rather than a
  // provider refund it is still watching. Its own state because the two are two answers to one
  // question - who has the money and what happens next - and the buyer's sentence, the label and
  // the control that pays it all move with the answer. Collapsing it into `refund_pending` is
  // what printed "we are still watching it" over money a person had to send (see the arm in
  // `applyOrderEvent`), and collapsing it into `refund_manual` would say a person owes a refund
  // the queue is already paying through the case route.
  "manual_pending",
  "partly_refunded",
  "refunded",
  "refund_manual",
  "refund_unverified",
  "disputed",
] as const;

export type MoneyFactState = (typeof MONEY_FACT_STATE_LIST)[number];

/**
 * What the stage line says on a placed order whose money is not the shop's any more.
 *
 * One entry per money fact state, keyed on the same tuple the union is built from (row 2266),
 * and the type says so: an `Omit` of the one member that is deliberately absent, not a
 * `Partial`. A `Partial` promised the comment's guarantee and did not give it - adding a state
 * to `MONEY_FACT_STATE_LIST` compiled, the lookup returned undefined, and the arm below handed
 * the new state the paid sentence, which is the defect 2266 exists to remove (row 3375).
 *
 * `disputed` is the omitted member because the moneyOutcome arms answer it before this map is
 * read; it is absent on purpose rather than given a sentence this arm would never reach. A
 * second state added to the list is a missing property here and a compile error, which is the
 * mechanism this map was always described as having.
 */
/**
 * The stage line for a refund a person owes, on both hand windows.
 *
 * `refund_manual` and `manual_pending` are two states because they are two routes - a person owes
 * the money and has not sent it, or the queue is paying it through the case route - and not because
 * the buyer is in two situations. On both, the refund is not back and the team is what sends it.
 */
const REFUND_WITH_THE_TEAM_SENTENCE =
  "Your refund is not back yet, and our team has it. The shop is not getting this order ready.";

export const REFUND_STATE_SENTENCE: Omit<Record<MoneyFactState, string>, "disputed"> = {
  refund_pending:
    "Your refund is being arranged, so the shop is not getting this order ready.",
  refund_unverified:
    // Row 3377. This state means the provider could not be read, not that a refund failed or
    // that one was sent - the event kind's own doc says it is not the same fact as a failed
    // refund, and the arm that sets it says a buyer must not be told an outcome nobody checked.
    // "Was sent" was that outcome claim. The house says the same fact as "Checking your refund"
    // and "Nobody has been able to read this refund at the payment provider"; this says it in
    // the stage line's own voice and claims nothing about the money having moved.
    "We could not confirm whether this order's refund went back, so the shop is not getting it ready.",
  refund_manual:
    REFUND_WITH_THE_TEAM_SENTENCE,
  // The same fact as `refund_manual` in the buyer's own words, and the same string: the two states
  // differ in which route pays the money, not in where it is. Written once so the two states cannot
  // drift into two descriptions of one situation, and so a reader comparing them compares routes
  // rather than prose.
  manual_pending: REFUND_WITH_THE_TEAM_SENTENCE,
  refunded: "This order's payment has been refunded, so the shop is not getting it ready.",
  partly_refunded: "Part of this order's payment has been refunded.",
};

/**
 * The refund states whose sentence claims money has already come back, and so is printed only when
 * the refunded figure is above zero. The in-flight states are deliberately not here: "Your refund is
 * being arranged" claims a refund started, which is true of a row that has not received the money
 * yet, and requiring the figure would silence the sentence for exactly the buyers it is for.
 */
const REFUND_SENTENCE_NEEDS_MONEY = new Set<MoneyFactState>(["partly_refunded", "refunded"]);

/**
 * The stage sentence for a refund state, or undefined for the one state the map deliberately omits.
 *
 * The narrowing lives here rather than in a cast at each read site: `disputed` is not a key of the
 * map, and an index with `as MoneyFactState` would type-check the omission away at exactly the two
 * places the type is meant to protect.
 */
const refundStateSentenceOf = (state: MoneyFactState): string | undefined =>
  state === "disputed" ? undefined : REFUND_STATE_SENTENCE[state];

/**
 * The money states whose own sentence IS the failure sentence, `refundLineFor("failed")`.
 *
 * Empty today, and it is an allow-list rather than a check against MONEY_FACT_STATE_LIST
 * on purpose. No state's line can say a refund failed - a failed automatic refund is a
 * flag on the payload, not something the fold derives - so a gate on the category
 * suppresses the buyer's failure paragraph on every row whose payload carries a state,
 * which is how a pending refund whose automatic attempt failed lost the only sentence
 * that said so. A category gate hides the members it grows; a list makes the next person
 * write the reason.
 *
 * The buyer's order page reads this to decide whether its failure paragraph would repeat
 * a line the status block already printed. It is exported so the rule can be guarded
 * rather than only commented: refund-failure-state-allow-list.spec.ts builds a state for
 * every member here and fails unless that state's own lines really do say the failure.
 * Adding a member is therefore two deliberate edits, and a typo is a type error.
 */
export const MONEY_STATES_THAT_SAY_THE_FAILURE: readonly MoneyFactState[] = [];

export type OrderMoneyState = "unpaid" | "paid" | MoneyFactState;

/**
 * The one status a buyer should read: the order's own answer, in the order the
 * facts win. Terminal beats in progress, money beats delivery, a problem beats
 * the step it was raised on - because a buyer looking at a shipped order with a
 * problem needs to read "problem", and a seller looking at the same order needs
 * the step underneath it, which is why both are returned.
 */
export type OrderHeadline =
  | "awaiting_payment"
  | "placed"
  | "packed"
  | "shipped"
  | "out_for_delivery"
  | "delivered"
  | "problem_reported"
  | "refunded"
  | "cancelled"
  | "closed_unpaid";

export type DerivedOrderState = {
  /** The projection of `orders.status`, or null when no event says. */
  status: string | null;
  /** The projection of `orders.deliveryStatus`, or null when no event says. */
  deliveryStatus: string | null;
  moneyState: OrderMoneyState;
  headline: OrderHeadline;
  /**
   * Which lifecycle state the fold ended on, decided here rather than by each reader.
   *
   * The axis used to be a function of the two columns that any reader could call, and every
   * reader that wanted it called `orderAxisOf` itself. That is the same answer as long as the
   * columns are the only input - and the wrong answer on the one shape this field exists for:
   * a log whose ending is a cancellation while the status column still holds the parcel's last
   * step, or a later event (a provider webhook settling money after the cancellation) that
   * overwrites the status column without un-ending the order. `wasCancelled` is a fact only the
   * fold carries, so a reader re-deriving from the columns answers "confirmed" on a cancelled
   * order. Computing it once here is what makes the axis and the headline agree by construction.
   */
  axis: OrderAxis | null;
  /**
   * How the order is paid for, as the log says it: `cod_placed` is the event that
   * makes an order a cash order, so the fact is in the log and the page does not
   * have to recover it from `paymentMethod`. Null when the log carries neither
   * placement event - a log that does not say, rather than a guess that looks like
   * an answer.
   */
  paymentTerms: "cod" | "prepaid" | null;
  /** The order's total as the placement event stated it; null when the log does not say. */
  totalMinor: number | null;
  problemOpen: boolean;
  /** A problem was reported and then resolved by a decision that did not cancel. */
  problemResolved: boolean;
  caseOpen: boolean;
  refundedMinor: number;
  /**
   * Where the figure above came from: the log, the order's column, or nowhere.
   *
   * The fold can only move `refundedMinor` from events, and a row written before those events
   * existed carries the figure in `orders.refundedMinor` with nothing in its log. Reading the fold
   * alone on such a row answers 0 - "nothing came back" - over money that did. So the figure keeps
   * its number and gains this beside it: `events` when an arm moved it, `column` when no arm did and
   * the order's own column carries the figure, `none` when neither does.
   *
   * The column wins only where the log is silent. A row whose log has a `refund_settled` is read
   * from the log even if the column disagrees, because the log is the account of what happened and
   * the column is a running total a writer keeps; where the two disagree the replay is the check
   * that reports it, and this field is what lets a reader see which one it was given.
   */
  refundedMinorSource: "events" | "column" | "none";
  /**
   * What the log says the shop still has committed to give back, whether or not it has moved: the
   * sum of `refund_committed` amounts less the movements every `refund_released` took back off it.
   * Null when no commitment in the log carried a figure - which is a
   * fact and not a zero. The cancel route writes the event without an amount exactly where the
   * total cannot price a refund (a total of zero, below zero, or unpriceable), because a figure
   * invented there would be money nobody was asked for; a fold that defaulted the absence to zero
   * would state the same false figure in another place.
   *
   * Deliberately not folded into `refundedMinor`, which is the money that MOVED (the sum of
   * `refund_settled` amounts). The column vocabulary already separates the two - `refundedMinor`
   * is the commitment and `refundSettledMinor` is the movement - and the fold's `refundedMinor`
   * took the settled meaning under the commitment's name. That naming is its own row; this field
   * is what a reader needs to say "owed" and "back" without asking a column.
   */
  committedMinor: number | null;
  /**
   * Kinds this build does not know, once each, in the order they appear.
   *
   * The fold ignores a kind it cannot read rather than guessing at it, which is
   * right; presenting the ignored result as the whole truth is not. A screen that
   * renders a state while this is non-empty has to say the state may be behind,
   * and the replay check reports the same rows.
   */
  unknownKinds: string[];
  /**
   * Whether a delivery happened, as a fact of its own.
   *
   * `deliveryStatus` cannot carry it: a cancellation overwrites that column with
   * "Cancelled" in the same update it writes the status, and the replay check compares
   * this fold to those columns, so a fold that kept "Delivered" there would drift from
   * every row ever cancelled. The delivery is therefore its own field, set by the
   * delivered arm and cleared by nothing: an ending is not an undelivery.
   */
  wasDelivered: boolean;
  /**
   * Whether the log ended this order, as a fact of its own.
   *
   * The same argument `wasDelivered` makes, in the other direction. A cancellation is the
   * one event that overwrites the delivery column - `applyOrderEvent`'s `cancelled` arm
   * writes "Cancelled" into it, and so do two database writers - so the column can say
   * where the parcel got to or that the order ended, never both. Keeping the ending as its
   * own field is what lets the axis answer "cancelled" without the column carrying it, and
   * it is what makes the column free to keep the parcel's last real step.
   *
   * Set by every kind that ends an order - the same five `isCancellationEvent` names - and
   * cleared by the revert, because a revert is the un-ending rather than another ending.
   */
  wasCancelled: boolean;
  /** When the unattributable-refund mark was set, or null when none stands. See OrderStateFields. */
  unattributedAt: string | null;
};

/**
 * The same snapshot, read for every field it carries except the mark it predates.
 *
 * This is the fold's base, not a reader's answer: a row written before the mark had a field is
 * otherwise perfectly readable, and the writer that folds the log over it must not discard
 * `problemOpen`, `problemResolved`, `paymentTerms` or a `refundedMinor` the column recorded just
 * because one field is absent. Answering `null` there would blank every fact the log never named -
 * the property `order-heal-folds-the-log` exists to hold.
 *
 * The mark itself is answered by the log on that path: `logSilentFields` fills the fields the fold
 * determined, so a stored mark event lands and a row with no such event keeps no mark. A reader
 * that is deciding whether to hold an order still uses `readOrderStateProjection`, which refuses
 * this snapshot - and `refundUnattributedOf` holds the order on the column.
 */
export const readOrderStateProjectionCarryingNoMark = (value: unknown): OrderStateProjection | null =>
  readOrderStateProjection(value, { tolerateMissingMark: true });

/**
 * Whether an order carries the unattributable-refund mark.
 *
 * The mark has two homes and the rule between them is one-directional, which is the whole reason
 * this function exists rather than each reader writing `Boolean(order.refundUnattributedAt)`:
 *
 * - The column wins. A mark set on the row is a mark, whatever the fold says, including when the
 *   fold says nothing. The webhook marks every order on a payment in one write and appends the
 *   events after it, so a row whose mark committed while its append did not is a real state - and
 *   on that row the column is the only place the fact lives.
 * - The fold may add. An event the column has not caught up with still holds the order; the log is
 *   authoritative for what it can express, and the mark is now something it can express.
 * - The fold may never take a mark away. A null from the log is not evidence that the column's
 *   mark was cleared: only a clear writes `refund_attributed`, and only that writes the column
 *   back to null.
 *
 * A reader that inverts either direction holds money on the wrong order, so the two cases are
 * pinned in `tests/unit/refund-unattributed-mark.spec.ts`.
 */
export const refundUnattributedOf = (order: {
  refundUnattributedAt?: Date | string | null;
  state?: { unattributedAt?: string | null } | null;
}): boolean => {
  if (order.refundUnattributedAt) return true;
  return Boolean(order.state?.unattributedAt);
};

const CANCELLED = "Cancelled";

/**
 * Fold the log into the state it implies.
 *
 * The two legacy columns are derived exactly as the writers write them, including
 * the places where the platform's own history is inconsistent: an order closed by
 * a webhook carries "Cancelled" and leaves `deliveryStatus` where it was, while an
 * order cancelled by the shared helper moves both. That is not an endorsement of
 * the inconsistency - it is what makes the replay check able to compare the log
 * against the columns today. Cut 2 collapses the two shapes into one state and
 * this fold loses its `order_closed` arm.
 */
/**
 * The nine fields a log folds into, before the headline is chosen.
 *
 * This is the fold's whole state, and it is separate from `DerivedOrderState` for one
 * reason: the headline is a rendering decision taken from the finished fields, so it is
 * not something an event can set. Keeping it out is what makes the fold a function of
 * (state, event) with nothing else in scope.
 */
export type OrderStateFields = {
  status: string | null;
  deliveryStatus: string | null;
  moneyState: OrderMoneyState;
  paymentTerms: "cod" | "prepaid" | null;
  /**
   * The order's total in piastres, as the placement event stated it; null when the log does not say.
   *
   * Row 3371 needs it in the FOLD's state, not only in the rendered one, because the refund arm has
   * to tell "a settlement of nothing on an order with nothing to refund" from "a settlement of
   * nothing on an order that has a total". The writers answer `full` with
   * `totalMinor > 0 && markerAfter >= totalMinor`, so a zero-total order can never be full, and
   * reading that flag alone called a settlement of nothing a part refund. The total is the other
   * half of that question, and it is a fact the log already carried (`order_placed` writes
   * `data: { shopId, totalMinor }`) and this fold was dropping.
   *
   * Null is not zero. A row that never came through the app has no placement event, and a cash
   * order's `cod_placed` carries the method and not the figure; inventing a total for either would
   * be pricing a row nobody can price, so the refund arm leaves its classification as it was.
   */
  totalMinor: number | null;
  refundedMinor: number;
  /**
   * Where `refundedMinor` came from. See DerivedOrderState: the log moves the figure, the order's
   * column is the fallback for a row whose log never spoke, and `none` is a row that carries
   * neither.
   */
  refundedMinorSource: "events" | "column" | "none";
  /**
   * What the log says is still committed, not moved. Null means no figure was priced. See
   * DerivedOrderState.
   */
  committedMinor: number | null;
  problemOpen: boolean;
  problemResolved: boolean;
  caseOpen: boolean;
  /** Whether a delivery happened. See DerivedOrderState. */
  wasDelivered: boolean;
  /** Whether the log ended this order. See DerivedOrderState. */
  wasCancelled: boolean;
  /**
   * When the order was marked as carrying a refund the platform could not attribute, as the mark
   * event's own timestamp; null when no mark stands.
   *
   * The column `orders.refundUnattributedAt` was the only place this fact lived, and the fold could
   * not see it, so a projection could not answer what the queue's hold reads. The event carries the
   * moment rather than a payload: the mark is when the write happened, which is the event's own `at`.
   */
  unattributedAt: string | null;
  unknownKinds: string[];
};

/**
 * The state of a log with no events in it.
 *
 * Deliberately NOT what `deriveOrderState` answers for an empty log: that answers null,
 * because "no log" and "a log that says nothing" are different facts and a projection has
 * to be able to tell them apart. This value is the identity the fold reduces from, and a
 * caller that starts here has already decided it is looking at a log.
 */
export const EMPTY_ORDER_STATE: OrderStateFields = {
  status: null,
  deliveryStatus: null,
  moneyState: "unpaid",
  paymentTerms: null,
  totalMinor: null,
  refundedMinor: 0,
  refundedMinorSource: "none",
  committedMinor: null,
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: false,
  wasCancelled: false,
  unattributedAt: null,
  unknownKinds: [],
};

/**
 * Every kind the fold has an arm for.
 *
 * Here rather than only in the switch so a property test can drive every one of them, and
 * so adding an arm without adding it here is a failing test rather than a silently
 * uncovered kind. The list is checked against the switch's own labels by
 * tests/unit/order-state-fold-reduce.spec.ts.
 *
 * The discriminator a writer keys its row on is that writer's own convention, and no
 * reader parses it - the log is read by kind and order. `dispute:<disputeId>` is shared by
 * both writers of a chargeback decision, the provider path and the reconciliation close, so
 * the same loss recorded twice appends once. `close:<orderId>` is the one close that has no
 * dispute behind it to name. A new writer picks the thing that caused its fact, not a shape
 * that happens to parse.
 */
export const KNOWN_ORDER_EVENT_KINDS = [
  "order_placed",
  "cod_placed",
  "payment_settled",
  "payment_abandoned",
  "payment_expired",
  "completion_refused",
  "order_closed",
  "cancelled",
  "cancellation_reverted",
  "ordered",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
  "receipt_confirmed",
  "delivery_reverted",
  "problem_reported",
  "dispute_resolved",
  "case_opened",
  "case_closed",
  "case_decided",
  "refund_attributed",
  "refund_committed",
  "refund_released",
  "refund_unattributed",
  "refund_settled",
  "refund_unsettled",
  "refund_failed",
  "refund_unverified",
  "refund_record_refused",
  "chargeback_opened",
  "chargeback_lost",
  "chargeback_won",
  "log_seq_healed",
] as const;

/**
 * The fields one arm decided, as opposed to the ones it left as they were.
 *
 * `status` and `deliveryStatus` start null in `EMPTY_ORDER_STATE` and no arm ever writes
 * null, so a state alone cannot answer the question the replay check has to ask: did the
 * log say this, or did it never speak? Both arrive as null. This record is the answer - a
 * field is here when an arm handed a value for it, and absent when every event in the log
 * left it alone.
 *
 * Monotonic on purpose: a field an earlier arm decided stays decided, because no arm can
 * un-say a fact. A field is therefore absent only when no event in the whole log named it.
 */
export type DeterminedOrderStateFields = Partial<Record<keyof OrderStateFields, true>>;

/**
 * The money state a commitment's window names.
 *
 * `refund_committed` carries the figure and, on the writers that know it, which window the money is
 * in: `pending` (the provider has it and has not paid out), `manual` (a person owes it), or
 * `manual_pending` (the queue is paying it through the case route). The fold answered
 * `refund_pending` for all three, so a cancelled order whose provider had refused its refund and
 * left a person to send it printed "we have not been able to confirm this refund yet ... we are
 * still watching it" - a false statement about where the money is and who is moving it, on a row
 * nothing was watching.
 *
 * An event that names no window is a movement of the commitment figure rather than a statement
 * about the route - the cap and allocation writers are shaped that way - so it leaves a hand state
 * standing instead of demoting it back to `refund_pending`. On every other shape the answer is
 * `refund_pending`, which is what the arm answered before it read the key: a row whose log never
 * named a window folds exactly as it did, so this changes nothing for the rows that carry no event.
 */
const committedWindowState = (window: unknown, standing: OrderMoneyState): OrderMoneyState => {
  if (window === "manual_pending") return "manual_pending";
  if (window === "manual") return "refund_manual";
  if (window === undefined || window === null) {
    return standing === "manual_pending" || standing === "refund_manual" ? standing : "refund_pending";
  }
  return "refund_pending";
};

/**
 * One event, folded into the state before it.
 *
 * Pure, and a function of exactly its two arguments: it cannot see the rest of the log,
 * the row, or the clock. That is the property the fold-equals-reduce test holds it to,
 * and the reason the projection can be written one event at a time later without the log
 * length mattering. The third argument is a record to fill and never an input: the state
 * this returns is the same whether one is handed over or not.
 */
export const applyOrderEvent = (
  state: OrderStateFields,
  event: FoldableOrderEvent,
  /**
   * Where the arm says which fields it decided, when the caller wants to know.
   *
   * An out-parameter rather than a field on the state, because the state is what writers
   * store and what every screen reads: a field carrying "which fields are real" would
   * change the shape of every stored snapshot and every expectation written against it, to
   * answer a question only the replay check asks. The fold's answer is unchanged whether or
   * not a record is handed over.
   *
   * Checked rather than trusted, because this function is also a reducer: `reduce` hands its
   * index here as a third argument, so `events.reduce(applyOrderEvent, EMPTY_ORDER_STATE)`
   * would record into a number and lose the answer without a word. A caller that wants the
   * record says so in a lambda - `(state, event) => applyOrderEvent(state, event, record)` -
   * and the shape a bare `reduce` produces is refused.
   */
  determined?: DeterminedOrderStateFields,
): OrderStateFields => {
  if (
    determined !== undefined &&
    (determined === null || typeof determined !== "object" || Array.isArray(determined))
  ) {
    throw new Error(
      `applyOrderEvent takes a record to fill as its third argument, and got ${Array.isArray(determined) ? "an array" : typeof determined}. Array.reduce passes its index here: name the record in a lambda, (state, event) => applyOrderEvent(state, event, record), so the fold's answer is kept rather than dropped.`,
    );
  }
  const data = (event.data ?? {}) as Record<string, any>;
  const next = (over: Partial<OrderStateFields>): OrderStateFields => {
    if (determined) {
      for (const [field, value] of Object.entries(over)) {
        // A null is the absence of a fact, not a fact: an arm that hands back null has said
        // nothing about the field, which is the same thing as not naming it.
        //
        // No arm in this switch hands an explicit null today, so no case in the fold specs
        // exercises this branch: it is defensive, and it is here so that an arm added later
        // cannot record a null as a decision.
        if (value === null || value === undefined) continue;
        determined[field as keyof OrderStateFields] = true;
      }
    }
    return { ...state, ...over };
  };
  switch (event.kind) {
    case "order_placed":
      return next({
        status: "pending_payment",
        deliveryStatus: "Ordered",
        paymentTerms: "prepaid",
        // Row 3371: the writer puts the order's total on this event and the fold kept the status and
        // dropped the figure. An event that carries no readable total leaves the field as it was,
        // because a null here means nobody can price this row rather than that it is free.
        totalMinor:
          typeof data.totalMinor === "number" && Number.isFinite(data.totalMinor)
            ? Math.round(data.totalMinor)
            : state.totalMinor,
      });
    case "cod_placed":
      // A cash order is placed without a card settling, so nothing has been
      // paid yet; the cash is collected at the door and confirmed later.
      return next({
        status: "Pending",
        paymentTerms: "cod",
        deliveryStatus: state.deliveryStatus ?? "Ordered",
      });
    case "payment_settled":
      return next({ status: "Paid", moneyState: "paid" });
    case "payment_abandoned":
      return next({ status: "abandoned" });
    case "payment_expired":
      return next(
        data.refundAlreadyBack
          ? { status: CANCELLED, wasCancelled: true }
          : { status: "abandoned" },
      );
    case "completion_refused":
      return next({ status: CANCELLED, wasCancelled: true });
    case "order_closed":
      return next({ status: CANCELLED, wasCancelled: true });
    case "cancelled":
      return next({ status: CANCELLED, wasCancelled: true });
    case "cancellation_reverted": {
      // The undo restores the pair the cancellation replaced, which is the one
      // fact whose payload is a state: it has nothing else to say.
      //
      // Only the half the payload carries is handed over, rather than the value read back
      // out of the state. On the states this fold can reach the two are the same answer - a
      // field the payload omits keeps what it had either way - so this is not a behaviour
      // change and no case can show one. It matters only to a caller that hands
      // `applyOrderEvent` a pre-seeded state and asks which fields this arm decided: passing
      // `state.status` through would report a decision the event did not make.
      const restored: Partial<OrderStateFields> = {};
      if (data.status != null) {
        restored.status = data.status;
        // The undo restores the pair the cancellation replaced, so an undo that names a
        // status un-ends the order and one that names nothing decides nothing - which is why
        // this sits inside the status branch rather than being set unconditionally. It is
        // the field's own rule applied to the arm's own payload: a revert that restores a
        // status that is itself a cancellation has not un-ended anything, and leaves the
        // fact standing.
        if (data.status !== CANCELLED) restored.wasCancelled = false;
      }
      if (data.deliveryStatus != null) restored.deliveryStatus = data.deliveryStatus;
      return next(restored);
    }
    case "delivery_reverted": {
      // The step it went back to, named in the payload: the reversal's own fact is the pair,
      // and a fold that had to guess the previous step would disagree with the row the write
      // landed on. No status is decided here - undoing a delivery says nothing about whether
      // the order is paid.
      //
      // `wasDelivered` is decided with it, and only in the direction the step actually went:
      // an order whose delivery was undone is not a delivered order, and the labels that read
      // this flag would otherwise keep saying it arrived. A reversal that names Delivered
      // leaves the flag alone rather than setting it - the forward `delivered` arm is what
      // makes an order delivered, and a revert is not that fact.
      if (data.deliveryStatus == null) return next({});
      const reverted: Partial<OrderStateFields> = { deliveryStatus: data.deliveryStatus };
      if (data.deliveryStatus !== "Delivered") reverted.wasDelivered = false;
      return next(reverted);
    }
    case "ordered":
      return next({ deliveryStatus: "Ordered" });
    case "packed":
      return next({ deliveryStatus: "Packed" });
    case "shipped":
      return next({ deliveryStatus: "Shipped" });
    case "out_for_delivery":
      return next({ deliveryStatus: "Out for Delivery" });
    case "delivered":
      // The one arm that records a delivery. Nothing clears it: an order that ends after
      // its parcel arrived still had one, and that is the fact the status block says.
      return next({ deliveryStatus: "Delivered", wasDelivered: true });
    case "receipt_confirmed":
      return next({ status: "Paid", moneyState: "paid" });
    case "problem_reported":
      return next({ problemOpen: true, problemResolved: false });
    case "dispute_resolved":
      if (data.outcome === "cancelled") {
        return next({
          problemOpen: false,
          problemResolved: true,
          status: CANCELLED,
          wasCancelled: true,
        });
      }
      return next({ problemOpen: false, problemResolved: true, status: "Paid", moneyState: "paid" });
    case "case_opened":
      return next({ caseOpen: true });
    case "case_closed":
      return next({ caseOpen: false });
    case "case_decided":
      // A decision ends the case; whether it moved money is a refund event.
      return next({ caseOpen: false });
    case "refund_committed": {
      // The figure the event carries, kept rather than dropped. `null` when it carries none, which
      // is the cancel route's arm on a row whose total prices no refund - absence means "no figure
      // was priced", never zero, and a default here would state money nobody was asked for. A
      // commitment adds to what is owed, not to what has moved, so this does not touch
      // `refundedMinor`.
      //
      // The window it names is the other half: which route owes the money. It used to be thrown
      // away, so every commitment read `refund_pending` and the buyer's sentence promised a
      // provider check on hand payouts nobody was watching (see `committedWindowState`).
      const committed = data.amountMinor;
      const priced = typeof committed === "number" && Number.isFinite(committed);
      return next({
        moneyState: committedWindowState(data.window, state.moneyState),
        ...(priced
          ? { committedMinor: Math.max(0, Math.round(Number(state.committedMinor ?? 0) + committed)) }
          : {}),
      });
    }
    case "refund_released": {
      // The commitment that came off the order, subtracted from the running total the same way
      // `refund_committed` adds to it. The payload is the movement and not the figure it leaves:
      // a fold that summed resulting figures would add this one to every commitment before it.
      //
      // Three things this arm deliberately does not do, each of them a fact it does not have:
      //
      //   - A release on a log that never priced a commitment leaves `committedMinor` null rather
      //     than subtracting from zero. Null is "no figure was priced", and a zero written here
      //     would say the order committed nothing, which is a different and stronger claim.
      //   - The subtraction is clamped at zero. A log whose releases outrun its commitments is a
      //     log missing a commitment, and a negative figure would be read as money the shop owes
      //     back twice. The clamp states the most the log can support instead.
      //   - `moneyState` is left where it stands. The word is about the money's journey, and a
      //     release moves none: choosing between paid, unpaid and cancelled here would be a guess
      //     the arm cannot support, and the events that know the answer (a settle, a chargeback
      //     outcome, a cancellation) say it in their own arms. A released commitment therefore
      //     leaves `refund_pending` standing until one of those lands - the word the row carried
      //     before this kind existed, unchanged by it.
      //
      //     One exception, and it is the state this file gained after that paragraph was written: a
      //     release that takes the last of the commitment off a row whose standing state is
      //     `manual_pending` clears it back to `refund_pending`. The hand state says a person is
      //     paying this refund, and the release that empties the commitment is the event that says
      //     no hand payout is happening - the case reopen's own release, which clears the column in
      //     the same transaction. `refund_pending` is a stopgap and not the honest answer: on a
      //     reopened row it still reads "we are still watching it" over money nothing is watching.
      //     The honest answer is the state the commitment displaced (paid, or partly_refunded when
      //     part had already settled), which this arm cannot recover because a release carries an
      //     amount and not the commitment it took back. That is the remembered-window design and its
      //     own row; until it lands, this is the sentence master printed on that row before the hand
      //     state existed, so the cut makes no new claim rather than a different wrong one.
      const released = data.amountMinor;
      const priced = typeof released === "number" && Number.isFinite(released);
      if (!priced || state.committedMinor === null) return next({});
      const movement = Math.max(0, Math.round(released));
      const left = Math.max(0, state.committedMinor - movement);
      return next({
        committedMinor: left,
        ...(left === 0 && state.moneyState === "manual_pending"
          ? { moneyState: "refund_pending" as const }
          : {}),
      });
    }
    case "refund_settled": {
      // Whether the log stated a figure at all, kept apart from the figure: a settlement that said
      // nothing about the amount and one that said an amount which clamps to zero are both "no
      // figure to show", and they are not the same fact.
      const statedRaw =
        data.amountMinor === undefined || data.amountMinor === null
          ? null
          : Number(data.amountMinor);
      const statedMinor =
        statedRaw === null || !Number.isFinite(statedRaw) ? null : Math.max(0, Math.round(statedRaw));
      // A stated negative is not a refund at all: the arm clamps it to zero rather than subtracting
      // money from the order, so it is a movement that settled nothing, not a share of anything.
      const statedNegative = statedRaw !== null && Number.isFinite(statedRaw) && statedRaw < 0;
      const refundedAfter = state.refundedMinor + (statedMinor ?? 0);
      return next({
        refundedMinor: refundedAfter,
        // The log has spoken about the figure, so it is the log a reader is being given - whatever
        // the column says, and whether or not this arm moved it by zero.
        refundedMinorSource: "events",
        // Row 3371. Three branches, and the order's total is what separates the first from the
        // others:
        //  - `full`: the writer says this covers the order AND the figure covers the total (row 4387),
        //    so it is refunded.
        //  - the movement settled nothing AND the settlement is one of the two shapes that settle
        //    nothing on purpose - a stated negative, which is not a refund, or a settlement on an
        //    order whose total is zero or unpriceable - so the state it found stands. This is the
        //    zero-total order the row was filed for: its writer can never answer `full`, because
        //    the writers' test is `totalMinor > 0 && markerAfter >= totalMinor`.
        //  - a settlement that STATED a zero, on a row whose refunded figure is zero (row 4309): the
        //    figure and the word have to agree, and a share of nothing did not come back. This is keyed
        //    on a stated zero and never on a missing amount: a settlement that stated nothing at all is
        //    a different fact, and the cancel refusal and the buyer's status line are built on it
        //    landing in `partly_refunded` below.
        //  - everything else is a part refund, and that includes a total the log never stated. An
        //    unknown total answers `partly_refunded` - the reading this arm gave before this row,
        //    when the flag alone decided - and it is not the keep-state arm: an order nobody can
        //    price is not an order with nothing to refund. A settlement that stated nothing about
        //    its amount lands here too, which is what the cancel refusal and the buyer's status
        //    line are built against.
        // Row 4387. The flag alone is not the word: `full` is the writer's statement that the order's
        // REFUNDED MARKER covers the total, and the marker counts commitments, while the fold's figure
        // is the money that MOVED. A settlement that carries the increment which finished the marker can
        // therefore state less than the total - `refund_settled` writes `amountMinor: increment` beside
        // `full: input.totalMinor > 0 && markerAfter >= input.totalMinor` - so the word said "refunded"
        // over a figure below the total, `outstandingRefundMinor` short-circuits on that word and
        // answered 0, and the cancel door read the same word and refused. The figure obeyed the word.
        //
        // So `refunded` now needs both: the claim AND a figure that covers the total. A null total keeps
        // the claim standing, because there is no figure for it to disagree with.
        //
        // A claim over a figure of zero keeps the state it found rather than falling through to
        // `partly_refunded`: the fix must not trade one disagreement for the other, and a word saying a
        // share came back over nothing is the same lie one branch over.
        //
        // Deliberately NOT the mirror: a figure that reaches the total WITHOUT a claim stays
        // `partly_refunded`. That label understates and no money figure is wrong for it -
        // `outstandingRefundMinor` answers 0 there, correctly, because the money did come back. The two
        // directions are not symmetric, and only the one above makes a figure lie.
        moneyState: (() => {
          const claimsFull = data.full === true;
          const coversTotal = state.totalMinor === null || refundedAfter >= state.totalMinor;
          if (claimsFull && coversTotal) return "refunded";
          if (claimsFull && refundedAfter <= 0) return state.moneyState;
          if (
            refundedAfter <= 0 &&
            (statedNegative ||
              statedMinor === 0 ||
              (state.totalMinor !== null && state.totalMinor <= 0))
          ) {
            return state.moneyState;
          }
          return "partly_refunded";
        })(),
      });
    }
    case "refund_unsettled": {
      // The mirror of the arm above, and its own kind rather than a negative `refund_settled` for the
      // reason the two refusal kinds above give: a replay comparing two values against two facts
      // cannot have one of them produce the other, and that arm clamps at zero, so a negative there
      // would add nothing rather than take anything off.
      //
      // It carries the movement, never the figure it leaves, because the fold sums movements. This
      // is money the order stopped counting as settled: a refund the provider failed after it was
      // counted. Without this arm the column can go down while the log can only go up, and the
      // nightly replay reports a correctly-behaving order as a contradiction for ever - a check that
      // teaches people to ignore the check.
      //
      // Clamped at zero and `moneyState` left where it stands, for the two reasons `refund_released`
      // gives above: the clamp states the most the log can support, and the word about the money's
      // journey belongs to the arm that knows the outcome - not to one that only knows a movement
      // was undone.
      const released = data.amountMinor;
      const priced = typeof released === "number" && Number.isFinite(released);
      if (!priced) return next({});
      const movement = Math.max(0, Math.round(released));
      const refundedAfter = Math.max(0, state.refundedMinor - movement);
      return next({
        refundedMinor: refundedAfter,
        refundedMinorSource: "events",
        // Row 4309. The clamp above can bring the figure to zero while the word still says money came
        // back, and this arm is where that word is left behind: settle 500, unsettle 500, and the row
        // reads a figure of zero with `partly_refunded` still standing. The same shape one state over
        // is worse, because `refunded` is not only a label: `outstandingRefundMinor` answers 0 for it
        // and `refundSettledRefusesCancel` refuses on it, so a row whose whole refund came back to the
        // shop told the buyer nothing was owed and refused the cancel. Both words clear here.
        //
        // A movement LARGER than the figure is a different problem - an over-subtraction the clamp
        // hides - and this cut must not make it speak: clearing the word there would tell a buyer
        // nothing came back when some of it did. The clear is therefore guarded on the movement being
        // covered by the figure, and an over-subtraction keeps the reading it had before this cut.
        // The arm's own rule
        // is that the word belongs to the arm that knows the outcome, and an unsettle that takes the
        // last of the money back knows one - nothing is refunded any more. `refund_released` above
        // already clears a word this way when its commitment empties, and this follows that shape
        // rather than inventing a second one.
        ...(refundedAfter === 0 &&
        movement <= state.refundedMinor &&
        (state.moneyState === "partly_refunded" || state.moneyState === "refunded")
          ? { moneyState: "paid" as const }
          : {}),
      });
    }
    case "refund_failed":
      return next({ moneyState: "refund_manual" });
    case "refund_unverified":
      // Deliberately its own state: "manual" tells a buyer the money is owed and a
      // person will pay it, which is a claim about money nobody has been able to
      // check. It is not terminal either - the sweep asks again - so it must not
      // read as an outcome.
      return next({ moneyState: "refund_unverified" });
    case "refund_record_refused":
      // A fact about the record, not about the money, and it decides no field. The columns this
      // write would have moved are exactly the ones that did not move, so an arm that set one
      // here would disagree with the row the replay check compares it against - and the row is
      // right: the refund is real at the provider and the order still does not carry it. What
      // the arm is for is the log: a person reconciling this order can find the figure that was
      // refused and why, which the columns cannot say.
      return state;
    case "refund_unattributed":
      // The mark's own moment, off the event rather than off the clock: the fold is a function of
      // the log, and a replay of the same log has to answer the same instant. `at` arrives as a Date
      // from the writer and as a string from a projected replay, so it is normalized here rather
      // than assumed. A row with no readable instant answers null instead of inventing one - the
      // writer always stamps `at`, so that is a malformed row, and the merge rule
      // (`refundUnattributedOf`) still holds the order on the column's mark.
      return next({ unattributedAt: instantOf(event.at) });
    case "refund_attributed":
      return next({ unattributedAt: null });
    case "chargeback_opened":
    case "chargeback_lost":
      return next({ moneyState: "disputed" });
    case "chargeback_won":
      // The bank gave the money back, so the dispute is over and what the
      // order kept is what it kept before it.
      return next({ moneyState: state.refundedMinor > 0 ? "partly_refunded" : "paid" });
    // The writer's own marker: it says the row's version was behind its log and the write
    // moved it up before appending the fact it was called for. It decides no field.
    case "log_seq_healed":
      return state;
    default:
      // An unknown kind is not folded into a guess. A log that carries one is
      // a log written by code this file does not know, and the replay check
      // reports the row rather than inventing a state for it. It is recorded
      // here so a screen can say its state may be behind instead of showing a
      // stale answer as the current one.
      if (state.unknownKinds.includes(event.kind)) return state;
      return next({ unknownKinds: [...state.unknownKinds, event.kind] });
  }
};

/**
 * The state a log describes, or null when there is no log at all.
 *
 * Null is not `EMPTY_ORDER_STATE`: a row with no events has no derived state to show,
 * and a row whose log exists but says nothing about status has one. Everything below is
 * the ordered reduce over `applyOrderEvent`, so the answer and the incremental write are
 * the same function rather than two that have to agree.
 */
const derivedOf = (fields: OrderStateFields): DerivedOrderState => {
  // Decided once, from the folded fields, because `wasCancelled` is a fact only the fold has.
  // A reader that re-derives the axis from the columns answers from the column on exactly the
  // shape the field exists for, and then the headline and the axis can disagree about whether
  // an order is over.
  const axis = orderAxisOf(fields);
  return {
    status: fields.status,
    deliveryStatus: fields.deliveryStatus,
    moneyState: fields.moneyState,
    axis,
    headline: headlineOf({
      axis,
      deliveryStatus: fields.deliveryStatus,
      moneyState: fields.moneyState,
      problemOpen: fields.problemOpen,
    }),
    paymentTerms: fields.paymentTerms,
    totalMinor: fields.totalMinor,
    problemOpen: fields.problemOpen,
    problemResolved: fields.problemResolved,
    caseOpen: fields.caseOpen,
    wasDelivered: fields.wasDelivered,
    wasCancelled: fields.wasCancelled,
    unattributedAt: fields.unattributedAt,
    refundedMinor: fields.refundedMinor,
    refundedMinorSource: fields.refundedMinorSource,
    committedMinor: fields.committedMinor,
    unknownKinds: fields.unknownKinds,
  };
};

/**
 * The fold, with the order's own column standing in where the log is silent.
 *
 * `columnRefundedMinor` is what `orders.refundedMinor` holds on the row being read, when the caller
 * has the row. It is used only when no arm moved the figure: a log that settled a refund is the
 * account of what happened, and the column is a running total a writer keeps, so the log wins where
 * the two disagree and the replay is what reports the disagreement.
 *
 * Absent or null means the caller has no row in hand - a replay over stored events, or a fold of a
 * log on its own - and the figure then stays whatever the log said, with `none` beside it.
 */
export const deriveOrderState = (
  events: StoredOrderEvent[],
  columnRefundedMinor?: number | null,
): DerivedOrderState | null => {
  if (!events || events.length === 0) return null;

  const ordered = [...events].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
  const folded = ordered.reduce((state, event) => applyOrderEvent(state, event), EMPTY_ORDER_STATE);
  return derivedOf(withColumnRefundedMinor(folded, columnRefundedMinor));
};

/**
 * The column's figure, for a fold the log never spoke to about it.
 *
 * A row written before the refund events existed carries `orders.refundedMinor` with nothing in its
 * log, and the fold alone answers 0 over money that moved. This is the one place that fallback
 * happens, so the number and its provenance cannot be set apart from each other.
 *
 * A column holding 0 is still the column: the figure is zero because the column says so, which is a
 * different fact from a row that carries no figure at all (`none`).
 */
export const withColumnRefundedMinor = (
  state: OrderStateFields,
  columnRefundedMinor: number | null | undefined,
): OrderStateFields => {
  if (state.refundedMinorSource !== "none") return state;
  if (typeof columnRefundedMinor !== "number" || !Number.isFinite(columnRefundedMinor)) return state;
  return {
    ...state,
    refundedMinor: Math.max(0, Math.round(columnRefundedMinor)),
    refundedMinorSource: "column",
  };
};

/**
 * The same state, with the record of which fields the log actually decided.
 *
 * The answer is the fold's own, field for field: this is `deriveOrderState` plus the one
 * fact a state cannot carry - whether a null in it means "the log said null" or "no event
 * in this log ever spoke about this field". Nothing an arm sets differently, and nothing
 * a writer stores.
 *
 * One reader today: the replay check (utils/order-events-replay.ts), which compares the
 * columns to the log and has to tell a disagreement from a silence. A row whose log is
 * `packed, shipped, delivered` and whose status column says "Cancelled" is two accounts of
 * what happened; a row whose log is the same three events and whose status column says
 * "Paid" is one account and one column that no event has ever mentioned, and those are not
 * the same finding.
 */
export type DeterminedOrderState = {
  state: DerivedOrderState;
  determined: DeterminedOrderStateFields;
};

export const deriveOrderStateWithDetermined = (
  events: StoredOrderEvent[],
): DeterminedOrderState | null => {
  if (!events || events.length === 0) return null;

  const determined: DeterminedOrderStateFields = {};
  const ordered = [...events].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
  const fields = ordered.reduce(
    (state, event) => applyOrderEvent(state, event, determined),
    EMPTY_ORDER_STATE,
  );
  return { state: derivedOf(fields), determined };
};

/**
 * The fold's fields as they are stored on the order row, with the version they were
 * taken at.
 *
 * `version` is `orders.stateVersion` at the write that produced them, so the snapshot
 * names its own position in the log. That is what makes a stale one detectable: a fold
 * taken from a snapshot read before a concurrent write landed is stamped with the older
 * version, and a reader that compares the stamp to the row's refuses it.
 */
export type OrderStateProjection = OrderStateFields & { version: number };

const MONEY_STATE_VALUES: readonly string[] = [
  "unpaid",
  "paid",
  ...MONEY_FACT_STATE_LIST,
];

/**
 * A stored snapshot, or null when the value is not one this build can read.
 *
 * The column is Json and a Mongo column enforces no shape: a snapshot written by an older
 * or newer build, a partial write, or an operator's hand edit all arrive here as `unknown`.
 * Validating every field and answering null for anything that does not fit is what lets the
 * reader fall back to the log instead of printing half a state - the same rule the fold
 * applies to an event kind it does not know.
 */
export const readOrderStateProjection = (
  value: unknown,
  options: { tolerateMissingMark?: boolean } = {},
): OrderStateProjection | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const version = raw.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
  const moneyState = raw.moneyState;
  if (typeof moneyState !== "string" || !MONEY_STATE_VALUES.includes(moneyState)) return null;
  const stringOrNull = (field: unknown): field is string | null =>
    field === null || typeof field === "string";
  if (!stringOrNull(raw.status) || !stringOrNull(raw.deliveryStatus)) return null;
  if (!stringOrNull(raw.paymentTerms)) return null;
  if (typeof raw.refundedMinor !== "number" || !Number.isFinite(raw.refundedMinor)) return null;
  // Where the figure came from. A snapshot written before this field existed cannot say what moved
  // its figure, and the two answers are not interchangeable:
  //
  //   - a non-zero figure was moved by an event, because before the field existed the only mover was
  //     one - `refund_settled` sums movements and nothing else could raise the number. `events` is
  //     true of it, and answering `none` would let `withColumnRefundedMinor` take the column over the
  //     event's own number on the next append that does not speak about the figure (a `packed`, a
  //     `delivered`), which is the drift the refunded-minor report exists to find written into the
  //     snapshot by the fix meant to make the field honest;
  //   - a figure of 0 is the commonest row this field predates, and `none` is the truth about it: no
  //     arm moved it. That is the answer the column fallback was built for, so a row the field
  //     predates goes back inside the mechanism rather than sitting outside it for ever.
  //
  // The edge, stated so the next reader does not rediscover it as a bug: a row settled and then
  // unsettled before the field existed nets 0, answers `none`, and the fallback takes the column's 0
  // - the same number, so nothing is lost.
  //
  // This is not the rule `unattributedAt` follows below, and the difference is the mechanism:
  // answering `column` there would claim the snapshot had read a column it never read, while here the
  // answer decides whether a column is read at all.
  const refundedMinorSource =
    "refundedMinorSource" in raw
      ? raw.refundedMinorSource
      : raw.refundedMinor === 0
        ? "none"
        : "events";
  if (refundedMinorSource !== "events" && refundedMinorSource !== "column" && refundedMinorSource !== "none") {
    return null;
  }
  // A snapshot without this field is a snapshot this build cannot read, and null sends the reader
  // back to the order's log - the same rule as `wasDelivered` and `wasCancelled`, and the same
  // cost: those rows re-fold on their next read. Absent is not null here, and the difference is the
  // whole field: null says "no figure was priced", absent says "this snapshot never asked".
  if (!("committedMinor" in (raw as Record<string, unknown>))) return null;
  const committedMinor = (raw as Record<string, unknown>).committedMinor;
  if (committedMinor !== null && (typeof committedMinor !== "number" || !Number.isFinite(committedMinor))) {
    return null;
  }
  // Row 3371: unlike `committedMinor`, an absent `totalMinor` is read as null rather than refused.
  // Null here means "the log never priced this order", and a snapshot written before this field
  // existed cannot say whether it did - but both answers leave the refund arm on the reading it had
  // before this cut, so refusing would send every stored row back to its log for a figure only this
  // row's zero-total fix asks for. A value that IS there and is not a number is still refused.
  const totalMinorRaw = (raw as Record<string, unknown>).totalMinor;
  if (
    totalMinorRaw !== undefined &&
    totalMinorRaw !== null &&
    (typeof totalMinorRaw !== "number" || !Number.isFinite(totalMinorRaw))
  ) {
    return null;
  }
  const totalMinor = totalMinorRaw === undefined ? null : (totalMinorRaw as number | null);
  for (const flag of ["problemOpen", "problemResolved", "caseOpen"] as const) {
    if (typeof raw[flag] !== "boolean") return null;
  }
  if (!Array.isArray(raw.unknownKinds) || raw.unknownKinds.some((kind) => typeof kind !== "string")) {
    return null;
  }
  // A snapshot without this field is a snapshot this build cannot read, and null is what
  // sends the writer back to the order's log. Answering false would print a state folded
  // from a shape that never recorded the fact - a delivered order shown as never delivered.
  const wasDelivered = raw.wasDelivered;
  if (typeof wasDelivered !== "boolean") return null;
  // Same rule as `wasDelivered`, and the same cost, stated rather than implied: a snapshot
  // written before this field existed is unreadable, and null sends the reader back to the
  // order's log, which is the answer rather than a guess. Those rows re-fold on their next
  // read and are re-projected on their next write, so nothing needs a backfill.
  const wasCancelled = raw.wasCancelled;
  if (typeof wasCancelled !== "boolean") return null;
  // Same rule as `wasDelivered`, and the one the row's body has to state: a snapshot written before
  // this field existed is UNREADABLE rather than read as null. Null is a fact - "no mark stands" -
  // and a default would print that fact over a row whose column says a mark is there, which is the
  // defect this cut exists to remove arriving inside its own fix. An unreadable snapshot sends the
  // reader back to the log, which is the answer.
  if (!("unattributedAt" in raw)) {
    // A snapshot written before this field existed is refused by default, because answering null
    // for it would print "no mark stands" over a row whose column says one does. The one caller
    // that tolerates it is the fold's base, which is not asking what the snapshot says about the
    // mark - it is asking for everything else the snapshot carries, so a heal does not blank the
    // fields the log never named. See `readOrderStateProjectionCarryingNoMark`.
    if (!options.tolerateMissingMark) return null;
  } else if (!stringOrNull(raw.unattributedAt)) return null;
  const unattributedAt = "unattributedAt" in raw ? (raw.unattributedAt as string | null) : null;
  return {
    version,
    status: raw.status,
    deliveryStatus: raw.deliveryStatus,
    moneyState: moneyState as OrderMoneyState,
    paymentTerms: raw.paymentTerms as "cod" | "prepaid" | null,
    totalMinor: totalMinor as number | null,
    refundedMinor: raw.refundedMinor,
    refundedMinorSource: refundedMinorSource as "events" | "column" | "none",
    committedMinor: committedMinor as number | null,
    problemOpen: raw.problemOpen as boolean,
    problemResolved: raw.problemResolved as boolean,
    caseOpen: raw.caseOpen as boolean,
    wasDelivered,
    wasCancelled,
    unattributedAt,
    unknownKinds: raw.unknownKinds as string[],
  };
};

/**
 * Every field a snapshot carries, in one list.
 *
 * Written out rather than derived from the type, because this list is what a merge walks: a field
 * added to `OrderStateFields` and forgotten here would be silently dropped from every heal that
 * carries the log-silent fields forward, and nothing would red.
 *
 * `committedMinor` was added to the type and not to this list, which is that failure exactly: a heal
 * would have carried every field forward but the one the fold had just learned to compute. Read
 * against `EMPTY_ORDER_STATE` at this head it is the only one missing, and
 * `tests/unit/order-state-projection.spec.ts` now asserts the two agree, so the next field added to
 * the type reds here instead of being dropped quietly.
 */
export const ORDER_STATE_FIELD_KEYS: readonly (keyof OrderStateFields)[] = [
  "status",
  "deliveryStatus",
  "moneyState",
  "paymentTerms",
  "totalMinor",
  "refundedMinor",
  "refundedMinorSource",
  "committedMinor",
  "problemOpen",
  "problemResolved",
  "caseOpen",
  "wasDelivered",
  "wasCancelled",
  "unattributedAt",
  "unknownKinds",
];

/**
 * The fields a stored snapshot holds that the log itself never named.
 *
 * A snapshot can carry facts an order's log never spoke about - a problem reported before this
 * module wrote events, a refund recorded on a column, a case opened through a route that appended
 * nothing. Folding such a log and using the result as the whole state blanks those fields, which is
 * the same kind of wrong as keeping the stale ones: the row would stop saying something true.
 *
 * So a writer that folds the log on a heal takes the fold's own answers for every field the log
 * decided, and the snapshot's answer for the rest. `determined` is the fold's record of which
 * fields its arms actually set (see `applyOrderEvent`), so this is a reading of the log rather than
 * a guess about it.
 */
export const logSilentFields = (
  snapshot: OrderStateFields,
  determined: DeterminedOrderStateFields,
): Partial<OrderStateFields> => {
  const out: Partial<OrderStateFields> = {};
  for (const key of ORDER_STATE_FIELD_KEYS) {
    if (determined[key]) continue;
    // Provenance is not a fact a snapshot can hand on. The figure is carried forward, and where it
    // came from has to be recomputed for the row being written: a heal that copied `events` off a
    // snapshot would claim the log spoke about a figure it never named, which is the one thing this
    // field exists to stop. The caller re-derives it from the fold it just did, plus the column.
    if (key === "refundedMinorSource") continue;
    (out as Record<string, unknown>)[key] = snapshot[key];
  }
  return out;
};

/**
 * A whole log folded to the fields it names, with the record of which fields those are.
 *
 * `null` for an empty log, because "no log" and "a log that says nothing" are different facts: the
 * identity is what a caller starts from when it has decided it is looking at a log, and a caller
 * that has not should be told there is nothing there.
 */
export const foldLogState = (
  events: FoldableOrderEvent[],
): { fields: OrderStateFields; determined: DeterminedOrderStateFields } | null => {
  if (events.length === 0) return null;
  const determined: DeterminedOrderStateFields = {};
  const fields = events.reduce(
    (state: OrderStateFields, event: FoldableOrderEvent) => applyOrderEvent(state, event, determined),
    EMPTY_ORDER_STATE,
  );
  return { fields, determined };
};

/**
 * Fold one event into a stored snapshot, stamped with the version the write will land on.
 *
 * A snapshot this build cannot read is not a reason to refuse the event: the fold starts
 * from the identity, exactly as a log with no readable history would, and the writer's
 * event is still recorded. The stamp is what keeps that honest - the result claims only the
 * version it was taken at, and a reader that finds the row at a different version ignores
 * it.
 */
export const projectOrderState = (
  previous: unknown,
  event: FoldableOrderEvent,
  version: number,
): OrderStateProjection => ({
  ...applyOrderEvent(readOrderStateProjection(previous) ?? EMPTY_ORDER_STATE, event),
  version,
});

/**
 * Whether a stored snapshot may be read in place of folding the log.
 *
 * Two conditions, both structural: the snapshot parses, and its stamp is the row's own
 * stateVersion. A row at version 0 has no log to have folded, so nothing there can be
 * current. Nothing about the state's content is consulted - a snapshot that folded a kind
 * this build cannot read is still the truth about the log, and its `unknownKinds` is what
 * makes the status block say the record may be behind.
 */
export const projectionIsCurrent = (
  value: unknown,
  stateVersion: unknown,
): value is OrderStateProjection => {
  const projection = readOrderStateProjection(value);
  const version = Number(stateVersion ?? 0);
  return !!projection && Number.isInteger(version) && version > 0 && projection.version === version;
};

/**
 * What a screen gets: the snapshot when it can prove it folded the log it sits on, the log
 * otherwise.
 *
 * The decision lives here, beside the rules it applies, rather than in the route: a route
 * that inlines it can be read wrong in one line and no test can see which answer it gave.
 * `events` is the log the caller has already read - the route reads it for other reasons
 * too - and it is folded only when the snapshot is not usable.
 */
/**
 * The money state a stored row carries, for a reader that has the row and not its log.
 *
 * Lists price hundreds of rows at a time and cannot fold each one's events; the snapshot is what the
 * writers left on the row, and it is the same fold the detail screens read when it is current. A row
 * whose snapshot is stale, absent, or from a build that cannot read it answers `null` - the columns
 * are then the only source, which is where every one of these readers was before this existed.
 */
export const moneyStateOfStoredRow = (row: {
  stateProjection?: unknown;
  stateVersion?: unknown;
  /**
   * The row's own refund figure. Inert on this path and passed anyway, because the fold here is
   * over an EMPTY log and `deriveOrderState` answers null before it ever looks at a column: the
   * figure is what the parameter means, not what this reader uses. The alternative - an optional
   * parameter - would let a screen that folds a real log forget it and read 0 over money that moved.
   */
  refundedMinor?: number | null;
}): string | null => orderStateForScreen(row.stateProjection, row.stateVersion, [], row.refundedMinor ?? null)?.moneyState ?? null;

/**
 * The settled refund figure the row's own fold carries: money that MOVED, not money committed.
 *
 * The seller's money readers price from `orders.refundedMinor`, which is the commitment column, and
 * the writers cap it at the order's total. A refund that settled past the total therefore leaves the
 * column short of the money that actually went back, and a reader holding only the columns prices the
 * order as keeping money it gave back. The fold keeps the settled sum under its own `refundedMinor`,
 * and this is that figure, read from the same stored snapshot `moneyStateOfStoredRow` reads.
 *
 * Null means "no fold in hand", and that is a different statement from zero: a row with no snapshot,
 * or one whose fold carried the column's figure rather than an event's, cannot answer this, and the
 * caller prices from the column exactly as it did before. Only a fold that an event moved counts -
 * `refundedMinorSource === "events"` - because a fold whose source is the column is carrying the
 * commitment figure under the settled name, which is the confusion this reader exists to avoid.
 */
export const settledRefundOfStoredRow = (row: {
  stateProjection?: unknown;
  stateVersion?: unknown;
  refundedMinor?: number | null;
}): number | null => {
  const state = orderStateForScreen(row.stateProjection, row.stateVersion, [], row.refundedMinor ?? null);
  if (!state || state.refundedMinorSource !== "events") return null;
  return Math.max(0, Math.round(Number(state.refundedMinor ?? 0)));
};

export const orderStateForScreen = (
  storedProjection: unknown,
  stateVersion: unknown,
  events: StoredOrderEvent[],
  /**
   * What `orders.refundedMinor` holds on this row. Required rather than optional, and for the reason
   * a default would hide: a caller that forgot it would read the fold alone and answer 0 over a row
   * whose column carries the figure, which is the defect this parameter exists to remove. Every
   * caller has the row, so every caller can pass it; `null` is the statement that the row carries
   * no figure, not the statement that the caller did not look.
   */
  columnRefundedMinor: number | null,
): DerivedOrderState | null => {
  const projection = readOrderStateProjection(storedProjection);
  if (projection && projectionIsCurrent(projection, stateVersion)) {
    return deriveOrderStateFromProjection(projection);
  }
  return deriveOrderState(events, columnRefundedMinor);
};

/**
 * The same shape `deriveOrderState` answers, from a snapshot that has already been checked
 * current. The headline is computed here rather than stored: it is a reading of the fields,
 * not a fact about the order, and a copy of it in the column would be one more thing that
 * can disagree.
 */
export const deriveOrderStateFromProjection = (
  projection: OrderStateProjection,
): DerivedOrderState => derivedOf(projection);

/**
 * The order's own lifecycle, as a value rather than as a shape of the headline.
 *
 * It is computed here, at derive time, from fields the projection already stores. It is not
 * stored: a column would have to be written by every writer that moves status or deliveryStatus,
 * and a snapshot carrying it would go stale on every row the moment the rule changed. Reading it
 * from the fields is what makes it impossible for it to disagree with them.
 *
 * Four values, and the four are every fact the log can produce today. There is no "returned"
 * because nothing writes a fact that would distinguish it, and a value nothing can reach is a
 * promise the fold cannot keep. (`closed` was named here as a missing fifth while the union
 * below held four; the type is the truth and this comment now follows it.)
 */
export type OrderAxis =
  | "awaiting_payment"
  | "confirmed"
  | "cancelled"
  | "closed_unpaid";

export const orderAxisOf = (fields: {
  status: string | null;
  deliveryStatus: string | null;
  /**
   * The log's own ending, when the caller has it. Both shapes answer "cancelled": a row
   * whose status column says Cancelled and a row whose log says so while the column still
   * holds the parcel's last step. That is the point of the field - the axis stops depending
   * on a column that cannot carry two facts at once.
   *
   * The `status === CANCELLED` arm below is not kept for the writers. It is kept for the
   * rows already written: an order cancelled before this field existed carries "Cancelled"
   * in its status column, nothing rewrites that column, and a reader that only asked the log
   * would call those orders confirmed. They are the population the arm exists for.
   */
  wasCancelled?: boolean;
}): OrderAxis | null => {
  // Nothing known is not "confirmed". A projection with neither field set is a row this cannot
  // read, and answering "confirmed" would be the axis asserting a fact about an order it has
  // not seen - the same class as a headline nothing can produce. The projection refuses a null
  // column today, which is why this is unreachable rather than wrong, but a value nothing can
  // produce is not the same thing as a value that is true.
  if (fields.status == null && fields.deliveryStatus == null) return null;
  if (fields.wasCancelled) return "cancelled";
  if (fields.status === CANCELLED) return "cancelled";
  if (fields.status === "abandoned") return "closed_unpaid";
  if (fields.status === "pending_payment") return "awaiting_payment";
  return "confirmed";
};

const headlineOf = (state: {
  axis: OrderAxis | null;
  deliveryStatus: string | null;
  moneyState: OrderMoneyState;
  problemOpen: boolean;
}): OrderHeadline => {
  // The lifecycle facts come from the axis the fold computed, in the same order they have
  // always been checked here: this is a refactor of where the reading happens, not of what it
  // answers. It takes the axis rather than the two columns because the columns cannot say the
  // one thing the axis knows - whether the log ended this order.
  const axis = state.axis;
  if (axis === "cancelled") return "cancelled";
  if (axis === "closed_unpaid") return "closed_unpaid";
  if (axis === "awaiting_payment") return "awaiting_payment";
  // The money is the outcome, so a refunded order says so even if a problem was
  // raised on it: nothing is left for the buyer to do about the parcel.
  if (state.moneyState === "refunded") return "refunded";
  if (state.problemOpen) return "problem_reported";
  switch (state.deliveryStatus) {
    case "Delivered":
      return "delivered";
    case "Out for Delivery":
      return "out_for_delivery";
    case "Shipped":
      return "shipped";
    case "Packed":
      return "packed";
    default:
      return "placed";
  }
};

/** The words a buyer reads for the headline. Cut 2's copy, kept beside the fold. */
export const ORDER_HEADLINE_LABEL: Record<OrderHeadline, string> = {
  awaiting_payment: "Waiting for payment",
  placed: "Order placed",
  packed: "Packed",
  shipped: "Shipped",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  problem_reported: "Problem reported",
  refunded: "Refunded",
  cancelled: "Cancelled",
  closed_unpaid: "Closed without payment",
};

/**
 * Which of the profile strip's three buckets an order belongs to.
 *
 * The strip counted the row's `deliveryStatus` column: "in progress" was everything that was
 * not Delivered and not Cancelled, and "completed" was Delivered. So a delivered order that a
 * case later refunded counted as completed, a cancelled order counted as neither, and the two
 * numbers did not add up to the orders on the page - the column answering while the list under
 * it answered from the fold.
 *
 * The buckets count the order's life, not its money: a delivered order that was refunded
 * afterwards still arrived, and the list beside the strip names the money on every row. The
 * delivery fact is read from the fold, because the fold is what the list reads; the headline
 * cannot be the bucket, because every refund shape carries the money word, so a test on the
 * label cannot tell the delivered-then-refunded row from the ones that never arrived.
 *
 * The precedence is about which record speaks to delivery, not which record exists, and it is
 * four lines:
 *
 *   1. A delivered event in the log means completed, whatever the column says.
 *   2. A cancellation in the log means cancelled, whatever the column says.
 *   3. No delivery fact in the log means the row's own column decides: Delivered completed,
 *      Shipped, Ordered, Packed or Out for Delivery in progress.
 *   4. Neither means in progress, so the three buckets still sum to the order count.
 *
 * The third line is the one that needs stating: a log that holds only money events says nothing
 * about delivery, and treating "a log exists" as "the log is authoritative about delivery" left a
 * delivered row whose only event was a refund settled counting as in progress. The opposite
 * mistake is just as easy - a column claiming the parcel arrived over a log that says it never
 * left - which is why the column answers only where the log is silent about delivery, not
 * wherever the log is quiet.
 */
export type OrderStage = "in_progress" | "completed" | "cancelled";

export const orderStageOf = (
  state: DerivedOrderState | null,
  /**
   * The row's own delivery column. It answers where the log says nothing about delivery - not
   * merely where there is no log at all, which is the reading this rule first shipped with and
   * the one a delivered row whose only event is a refund settled fell through.
   */
  record: { deliveryStatus?: string | null } = {},
): OrderStage => {
  const logStep = state?.deliveryStatus ?? null;
  const columnStep = record.deliveryStatus ?? null;

  // 1. The log says the parcel arrived. That is the completion, whatever the column says.
  if (logStep === "Delivered") return "completed";
  // 2. The log says the order was cancelled. Nothing is coming, whatever the column says.
  if (
    logStep === "Cancelled" ||
    state?.headline === "cancelled" ||
    state?.headline === "closed_unpaid"
  ) {
    return "cancelled";
  }
  // 3. The log says nothing about delivery at all - it may still hold money events - so the
  // row's own record answers. This is the row the first version of this rule got wrong: a
  // delivered column whose only event is a refund settled stayed in progress.
  if (logStep === null) {
    if (columnStep === "Delivered") return "completed";
    if (columnStep === "Cancelled") return "cancelled";
  }
  // 4. A refund in full on an order the log never moved out of the shop: nothing is coming.
  // Scoped to the steps that mean the parcel has not left, so a refund on a shipped order is
  // not called cancelled while the parcel is still on its way. The column does not answer here:
  // a log that says "placed" is not silent about delivery, and a column claiming the parcel
  // arrived over a log that says it never left is the stale column this rule refuses.
  if (state?.moneyState === "refunded" && (logStep === null || logStep === "Ordered" || logStep === "Packed")) {
    return "cancelled";
  }
  return "in_progress";
};

export const isTerminalHeadline = (headline: OrderHeadline): boolean =>
  headline === "cancelled" || headline === "refunded" || headline === "closed_unpaid";

/**
 * The arrival, said as a sentence of its own.
 *
 * The step sentence for Delivered is "It arrived.", and under a step that pronoun has the step
 * for its antecedent. Under an ended order it does not: the line lands directly below the
 * refund sentence - "The refund has been issued to your payment method. It can take 5 to 10
 * business days to appear..." - so the nearest antecedent for "It" is the refund, and the line
 * can be read as "the refund arrived", which the sentence above it has just spent a clause
 * denying. Same on the cash arm. A noun costs one word and cannot bind to the wrong thing.
 */
export const ARRIVED_BEFORE_ORDER_ENDED_LINE = "Your parcel arrived.";

/** What one delivery step reads as, in the buyer's words. */
export const DELIVERY_STEP_SENTENCE: Record<string, string> = {
  Ordered: "The shop is getting it ready.",
  Packed: "It is packed and waiting for the courier.",
  Shipped: "It has left the shop.",
  "Out for Delivery": "The courier has it and is on the way to you.",
  Delivered: "It arrived.",
};

/** Said on a refunded order that was never delivered. */
export const REFUNDED_BEFORE_DELIVERY_LINE =
  "This order was refunded before it was delivered.";

/**
 * The money states that are a fact about money, as opposed to "unpaid" or "paid",
 * which say nothing about a refund.
 *
 * This is what a caller may suppress a column-derived line for. Suppressing on the
 * state merely existing is how a paid order cancelled today lost its refund line:
 * `order.state` is non-null for any order with one event row, and the fold can only
 * reach these five when a refund or dispute event exists - which nothing writes yet.
 * So a page that gates on `state` says nothing about a refund that is genuinely owed.
 */
/** Whether the fold has a money fact to speak with, and so may replace the columns. */
export const stateCarriesMoneyFact = (state: DerivedOrderState | null | undefined): boolean =>
  !!state && (MONEY_FACT_STATE_LIST as readonly string[]).includes(state.moneyState);

/** Said when the log holds a kind this build cannot read. */
export const STATE_MAY_BE_BEHIND_LINE =
  "Part of this order's history was recorded by a newer version of the site, so this status may be behind.";

import type { MoneyOutcome } from "./money-outcome";

export type OrderStatusContext = {
  /** Nothing was taken online, so the card wording would describe a payment that is not there. */
  cashOnDelivery?: boolean;
  /**
   * Where the buyer's money is, decided once by moneyOutcomeOf and read here rather than
   * inferred again.
   *
   * The stage line was the line that lied on a chargeback-lost row: the log says the order
   * was placed and money arrived, so this module printed "The shop has your payment and is
   * getting the order ready" over a payment the bank had already clawed back. The fold
   * cannot see the loss columns, so the answer is passed in rather than guessed.
   */
  moneyOutcome?: MoneyOutcome;
  /**
   * Who cancelled, read off the `cancelled` event's actor at the call site.
   *
   * It belongs in the fold, and it will go there the next time that file is open
   * for changes. It is passed in rather than folded today because the fold is cut,
   * verified and queued, and a field added to it now would mean a new patch-id and
   * a full gate run for a fact the caller already has in hand.
   */
  cancelledBy?: OrderEventActor | null;
  /**
   * Why it was cancelled, off the same event (register row 2222).
   *
   * The buyer read one sentence for every cancellation that was not their own, so a shop an
   * operator closed and an order a newer checkout replaced said the same thing. The cause is the
   * fact that tells them apart, and it is passed in for the same reason `cancelledBy` is: the
   * fold does not carry it and the sentence is chosen here.
   */
  cancelledCause?: OrderCancellationCause | null;
  /**
   * Whether the cancellation's refund went through, off the same event (row 2222).
   *
   * The shop_blocked sentence promised the buyer their money was on its way back, and the write
   * that closes a blocked shop carries `refunded: false` when the refund failed. The seller's
   * line had the branch and the buyer's did not, which is how a shared fact becomes a one-sided
   * claim. Passed in for the same reason the cause is: the fold does not carry it.
   */
  cancelledRefunded?: boolean | null;
  /**
   * The order's total in the units `orders.total` stores - major, not piastres.
   *
   * The caller passes the row's own field, and this module converts once, because a
   * caller that has to remember to multiply is the same shape as a caller that has to
   * remember to select a currency. `refundedMinor` comes from the log in piastres; the
   * two are compared below in piastres.
   */
  totalMajor?: number | null;
  /**
   * The order row's own `deliveryStatus` column, used here as a veto and never as the answer.
   *
   * The fold says where the parcel is, and that stays the only thing that decides it. But the
   * fold's step is built from the log, and a row whose delivery predates the log has a log that
   * says "Ordered" - a positive answer that is simply wrong about a parcel already delivered.
   * So the column may not be read as "it arrived"; it may only stop a sentence claiming the
   * opposite, which is the one claim a buyer reads as an account of their own parcel.
   */
  deliveryStatusColumn?: string | null;
  refundMethod?: "card" | "cash" | null;
  /**
   * Whether the refund has been handed to a person to pay, rather than left with the provider.
   *
   * The fold has one money state for both windows: a refund the provider is still completing and a
   * refund the refund queue has taken over both read `refund_pending`. The window is a column the log
   * never sees - the row's `refundStatus` - so the caller passes it, and the sentence is chosen from
   * it here. Without it a buyer whose money is being sent by hand reads "we have not been able to
   * confirm this refund yet ... we are still watching it", which promises a provider check nobody is
   * making on money nobody is watching.
   *
   * The window is `manual_pending` and not every hand-payout status. `manual` means the automatic
   * refund did not go through and a person records a transfer - but a card row can carry `manual`
   * while the provider may still have sent it, and there the log's "still with the provider" is the
   * sentence that outranks the column. That priority is pinned by a case in
   * order-page-cancelled-state.spec.tsx, and widening this to `manual` reverses it.
   */
  refundHandPaid?: boolean;
  /**
   * The row's own `refundStatus` says the provider could not be read, and the fold still calls the
   * refund partial.
   *
   * The two facts are not in conflict: the log knows part of the money came back, and the column
   * says nobody could ask the provider about the rest. The log has no arm for that pair - it folds
   * to `partly_refunded` and prints the settled figure as the whole of what is known - so the
   * column is passed in, the same way `refundHandPaid` is, and the arm below stops at the part.
   * Without it the page shows a settled figure and a bank window under it with nothing saying the
   * remainder was never confirmed, which reads as a refund on its way.
   */
  refundUnconfirmed?: boolean;
  /** The order page is printing the confirmed amount instead of its case refusal. */
  refundAmountReplacesRefusal?: boolean;
  /**
   * Which of the refund sweep's three guards has stopped this row being asked again.
   *
   * It is here for the same reason `cancelledBy` is: the fact is not in the fold, and the
   * sentence that needs it is chosen in this module. The three guards are columns the log
   * never sees, so a row in "unverified" that picks up a dispute stamp, a case hold or a
   * chargeback loss goes on reading "we will try again" - a promise nobody keeps - unless
   * the caller passes the stop. See @packages/utils/refund-sweep.
   */
  refundSweepStopped?: string | null;
};

export type OrderStatusView = {
  /** The one status line. */
  label: string;
  /**
   * A stable code for the sentence, not its text: what the sentence *is*, so a caller that has
   * its own sentence can tell whether the two say the same thing without comparing copy. Absent
   * means the producer did not name it, and a caller must treat that as "not comparable" rather
   * than as a match or a mismatch.
   */
  key?: string;
  /** The sentence under it. */
  sentence: string;
  /** The sentence directly addresses the buyer. */
  buyerUpdate: boolean;
  /** The secondary lines, in the order the design puts them. */
  lines: string[];
};

/**
 * The words for a state, as the buyer's page renders them.
 *
 * One status line, one sentence, then the secondary lines in a fixed order: the
 * caveat that the state may be behind, the money, the step under a problem, the
 * delivery fact a refund demoted. That order is the design rather than a layout
 * choice - the fold decides which axis leads, and this function decides only what
 * the demoted one is allowed to say.
 */
/**
 * The money line for a state, or null when the state has no money fact to speak with.
 *
 * The `never` at the end is the point: `OrderMoneyState` is a closed union built from
 * `MONEY_FACT_STATE_LIST`, so a state in the gate with no arm here fails to compile
 * rather than rendering silence. That is the failure this file has produced twice -
 * `stateCarriesMoneyFact` true, the column line suppressed, and no sentence under it.
 */
const moneyLineOf = (
  state: DerivedOrderState,
  ctx: OrderStatusContext,
  totalMinor: number | null
): string[] => {
  if (ctx.refundAmountReplacesRefusal && state.moneyState !== "disputed") return [];
  switch (state.moneyState) {
    case "unpaid":
    case "paid":
      return [];
    case "refund_pending": {
      // The same three guards stop a pending row being asked again, and the pending
      // sentence promises the sweep is still watching it. One sentence per cause, from the
      // token the caller passes.
      const stoppedBy = refundSweepStopNamed(ctx.refundSweepStopped);
      if (stoppedBy === "chargebackLoss") return [CHARGEBACK_LOST_LINE];
      if (stoppedBy === "caseHold") return [UNVERIFIED_CASE_HOLD];
      if (stoppedBy === "disputeStamp") return [UNVERIFIED_DISPUTE_STAMP];
      // A hand payout is not waiting on a provider, so the pending sentence's promise - that the
      // sweep keeps watching the row and a person takes it over if it cannot confirm - describes a
      // queue this row is already past. The hand-payout sentence says the money is still owed and how
      // it travels, which is the fact a buyer can act on.
      //
      // This is the column's arm now, not the log's: a commitment that names `manual_pending` folds
      // to that state and takes its own arm below. What still arrives here is the row whose column
      // says `manual_pending` while its log's last window did not - the handoff write sets the
      // column before any event names the new window - and `refundHandPaid` is how the caller says
      // so.
      if (ctx.refundHandPaid) {
        // Part of the money already back, the rest to be paid by hand. The whole-order sentence
        // says all of it is still owed, which the fold's settled figure contradicts - and this line
        // prints under a headline whose own sentence already names the part, so the two would
        // disagree about one payment on one screen. The part sentence is the reader's own
        // (refund-status.ts, the hand arm), reached here from the fold rather than the row.
        const movedMinor = Math.max(0, Math.round(Number(state.refundedMinor || 0)));
        if (movedMinor > 0 && totalMinor !== null && totalMinor > 0 && movedMinor < totalMinor) {
          return [handRefundOverPartialLine(formatEgp(movedMinor / 100), formatEgp(totalMinor / 100))];
        }
        return [refundLineFor("manual_pending")];
      }
      return [refundLineFor("pending")];
    }
    case "manual_pending": {
      // The fold's own hand window, now that a commitment can name it. The words are the hand
      // states' own from `refundLineFor`, and the part variant is the one the `refund_pending` arm
      // above reaches from the column: the same pair, chosen from the log instead of from a field
      // the log never sees. A buyer whose refund is being paid by a person must not read the
      // provider sentence, which promises a check nobody is making.
      const movedMinor = Math.max(0, Math.round(Number(state.refundedMinor || 0)));
      if (movedMinor > 0 && totalMinor !== null && totalMinor > 0 && movedMinor < totalMinor) {
        return [handRefundOverPartialLine(formatEgp(movedMinor / 100), formatEgp(totalMinor / 100))];
      }
      return [refundLineFor("manual_pending")];
    }
    case "refund_manual":
      return [refundLineFor("manual")];
    case "disputed": {
      // The state covers two rows and the sentence has to say which one this is. The loss
      // fact is the one the caller already holds - the sweep's stop token, which the server
      // computes from the loss columns - so the card's stage line and this sentence are
      // selected by the same input rather than by two people wording them alike. An
      // undecided dispute is "is taking", a lost one is "has taken", and neither row may
      // print the other's tense.
      if (refundSweepStopNamed(ctx.refundSweepStopped) === "chargebackLoss") {
        return [CHARGEBACK_LOST_LINE];
      }
      return [refundLineFor("disputed")];
    }
    case "refund_unverified": {
      // The provider could not be read, so the money may already be back and nobody
      // has confirmed it. Its own sentence, and its own arm: without this the state
      // carries a money fact, the page suppresses the column line, and the buyer reads
      // silence - which is cut 2's defect on the state this cut adds.
      //
      // Unless the sweep has stopped asking. The retry sentence promises a retry, and the
      // three guards that take a row out of the sweep are columns the fold never sees, so
      // the caller passes which one it was. One sentence per cause: a case hold is the
      // buyer's own case and must not mention the provider, a stamp is the row nobody has
      // answered on and claims no cause, and a loss is a row the bank has answered on, which
      // the disputed sentence already describes.
      const stoppedBy = refundSweepStopNamed(ctx.refundSweepStopped);
      if (stoppedBy === "chargebackLoss") return [CHARGEBACK_LOST_LINE];
      if (stoppedBy === "caseHold") return [UNVERIFIED_CASE_HOLD];
      if (stoppedBy === "disputeStamp") return [UNVERIFIED_DISPUTE_STAMP];
      return [refundLineFor("unverified")];
    }
    case "partly_refunded": {
      // #1328's pair, not a second sentence: the settled figure and the total, then
      // the line under it saying when the money shows up. The comparison needs both
      // figures, so a total we do not have is a sentence we do not print - the rule
      // partialRefundOf applies to the column path (refund-status.ts:253-268).
      if (totalMinor === null || !Number.isFinite(totalMinor) || totalMinor <= 0) return [];
      const refundedMinor = Number(state.refundedMinor || 0);
      // The guard, and it is a separate protection rather than a variant of the sentence:
      // a settled partial whose record carries no amount - `refund_settled` with `data:
      // null`, which is every event older than the field, or one with `{ full: false }` and
      // no amount, or a recorded `amountMinor: 0` - folds to a figure of zero. The pair
      // would then print "0.00 EGP of 500.00 EGP has been refunded", a figure the provider
      // never reported, printed as though it had. The condition is stated as the figure
      // this arm is about to print being zero in an arm that says money came back, not as
      // a claim about which sources were consulted: the guard is only as honest as the rule
      // that every writer pairs the amount with the marker, and that rule is not enforced.
      //
      // No window under the sentence that follows this arm either: these rows are months
      // old by construction, and a waiting-time line invites a buyer to wait instead of
      // asking, right after the sentence told them an amount came back that they cannot
      // see. The window's own words are not spelled here on purpose - they live once, in
      // `REFUND_WAITING_TIME`, and a spec counts them across the source tree, so a comment
      // that retypes them is a second source for a promise the buyer is given.
      if (refundedMinor <= 0) {
        return [partialRefundWithoutAmount(formatEgp(totalMinor / 100))];
      }
      if (refundedMinor >= totalMinor) {
        // Every piastre came back and the log still calls the refund partial: the
        // whole-order sentence is the true one, and "500.00 EGP of 500.00 EGP has been
        // refunded" is arithmetic on a money line.
        return [refundLineFor("refunded", ctx.refundMethod ?? "card", { moneyBack: true })];
      }
      const settled = formatEgp(refundedMinor / 100);
      // The window names the settled amount rather than "it", because the line above it in this
      // state is about the part of the order that has not been confirmed: an unanchored window sat
      // under the unconfirmed line and read as a promise about the rest. The words of the promise
      // live once, in refund-copy, and a spec counts them across the tree - they are not spelled
      // here.
      if (ctx.refundUnconfirmed) {
        return [
          partialRefundSentence(settled, formatEgp(totalMinor / 100)),
          PARTIAL_REFUND_UNCONFIRMED_LINE,
          ...(ctx.refundMethod === "cash" || ctx.refundHandPaid ? [] : [partialRefundIssuedNote(settled)]),
        ];
      }
      return [
        partialRefundSentence(formatEgp(refundedMinor / 100), formatEgp(totalMinor / 100)),
        // The note names a provider and a statement, and a hand payout has neither: the money was
        // paid back by a person, so there is no provider completing it and nothing to watch for in a
        // bank or wallet. refund-status.ts guards the same note on two clauses - the status the queue
        // wrote when it took the refund over, and a cash order - and this arm read only the second:
        // a row whose refund had been handed to a person still printed a bank window under it, two
        // lines above a money block saying the rest is paid back by hand. `refundHandPaid` is the
        // caller's reading of `refundStatus === "manual_pending"`, which is the status this arm never
        // looked at; the whole-order sentence three lines above reads the method, and this reads both.
        ...(ctx.refundMethod === "cash" || ctx.refundHandPaid ? [] : [partialRefundNote]),
      ];
    }
    case "refunded":
      return state.headline === "refunded"
        ? []
        : [refundLineFor("refunded", ctx.refundMethod ?? "card", { moneyBack: true })];
  }
  // The assignment is the compile-time guarantee: a money state with no arm fails to
  // typecheck here. The return is the runtime answer, because `order.state` arrives as
  // JSON and nothing validates it - during a rolling deploy the service can send a
  // money state this bundle does not know, and a page missing one money line is better
  // than a page that throws on a buyer.
  const unhandled: never = state.moneyState;
  void unhandled;
  return [];
};

export const orderStatusView = (
  state: DerivedOrderState,
  ctx: OrderStatusContext = {}
): OrderStatusView => {
  // One conversion, at the boundary: everything below this line is piastres.
  const totalMinor = toMinorUnits(ctx.totalMajor ?? null);
  const lines: string[] = [];
  const push = (line: string | null | undefined): void => {
    if (line && !lines.includes(line)) lines.push(line);
  };

  let sentence = "";
  // Set only by the branch that knows which sentence it is setting. Left absent everywhere else
  // on purpose: a caller comparing keys must be able to tell "no code" from "a code".
  let key: string | undefined;
  let buyerUpdate = false;
  // Set when the status sentence itself says the bank took this payment back. The money
  // line has its own wording of the same cause, and printing both on one card is one fact
  // told twice - the row this change is for. Scoped to the sentence that says it: on a
  // packed, shipped or delivered order the sentence says where the parcel is, so the money
  // line stays and remains the only place the cause appears.
  let sentenceStatesChargeback = false;
  switch (state.headline) {
    case "awaiting_payment":
      // The money clause is not here: "Nothing has been charged yet" is the payment
      // block's sentence, and a status sentence that says it first teaches the buyer to
      // skim the line that matters. One fact, one place on the screen.
      sentence = "We will start on this order when the payment goes through.";
      break;
    case "placed":
      // The paid sentence is selected by the fold, never by the caller's flag: a
      // sentence that states a money fact has to be true because of the log. The
      // cash sentence keeps the flag and adds the condition the ruling names - it
      // may not render on an order the log says is paid.
      if (state.problemResolved) {
        buyerUpdate = true;
        // Without this the page reads as if the problem was never raised, and it
        // outranks the payment sentence: the buyer already knows they paid, and the
        // problem they raised is the thing they are waiting on an answer about.
        sentence =
          "The problem you reported was looked at, and the order is moving again.";
      } else if (ctx.moneyOutcome?.kind === "disputed_open") {
        buyerUpdate = true;
        // The bank is taking it back and has not decided. Present tense, and no claim about
        // where the money is: a dispute in flight is not a clawback, and the row that said
        // so was reading a token written when the dispute opened.
        sentence =
          "Your bank is taking this payment back through a chargeback, so nothing is settled on this order until the bank decides.";
        sentenceStatesChargeback = true;
      } else if (ctx.moneyOutcome?.kind === "taken_back_by_bank") {
        buyerUpdate = true;
        // The bank has the money, so nothing on this card may say the shop does. The order
        // is still placed; what changed is who holds the payment.
        sentence =
          "Your bank has taken this payment back through a chargeback, so the shop does not have your money.";
        sentenceStatesChargeback = true;
      } else if (
        // A sentence that says money has come back is printed only when money has actually come
        // back. The state alone is not enough: a zero-total order with nothing refunded is
        // classified `partly_refunded` by the fold (a state bug, filed as its own row), and
        // printing "Part of this order's payment has been refunded" to a buyer who has had nothing
        // back is the same defect this change removes, inverted. The in-flight states are exempt:
        // "Your refund is being arranged" claims a refund started, not money returned, and it is
        // true of a row whose refund has not landed yet.
        (REFUND_SENTENCE_NEEDS_MONEY.has(state.moneyState as MoneyFactState)
          ? Math.max(0, Math.round(Number(state.refundedMinor || 0))) > 0
          : true) && refundStateSentenceOf(state.moneyState as MoneyFactState)
      ) {
        buyerUpdate = true;
        // A refund state is not "the shop has your payment and is getting the order ready":
        // that sentence is about a payment the shop holds for an order it is preparing, and on
        // every state here the money is going back or has gone back (row 2266). This arm used
        // to carry the paid sentence for all of them, on the argument that it was "at least
        // true about the past" - which it is not, once the refund has been promised: a buyer
        // waiting on cash read that the shop had their money and was preparing their order.
        // `disputed` never reaches here: the moneyOutcome arms above answer it.
        // The sentence each state gets says only what the state says, and the code is its own
        // so the payment block's line is not suppressed by a stage line about a different fact.
        key = "refund_in_progress";
        sentence = refundStateSentenceOf(state.moneyState as MoneyFactState) as string;
      } else if (state.moneyState !== "unpaid") {
        buyerUpdate = true;
        // The states left are `paid` and the no-fact case: the shop does hold this payment
        // and is getting the order ready.
        // The same sentence the payment block can print for a paid order, so it carries the same
        // code: the page suppresses one of the two by comparing codes, not copy.
        key = "paid_in_progress";
        sentence = "The shop has your payment and is getting the order ready.";
      } else if (
        // Cash, and the log does not say paid: the sentence says when the money moves.
        // The log answers this itself now - `cod_placed` is the event that makes an
        // order a cash order - so the caller's flag is only consulted for a log that
        // carries neither placement event and therefore does not say.
        state.paymentTerms === "cod" ||
        (state.paymentTerms === null && ctx.cashOnDelivery)
      ) {
        buyerUpdate = true;
        // The one place that knows this sentence is the cash instruction, so the code is set
        // here rather than re-derived by a caller that cannot see this branch.
        key = "cash_instruction";
        sentence = "You pay when it arrives.";
      } else {
        // No paid state in the log, and the caller's flag does not make one. The flag
        // may narrow the choice, never widen it: a sentence asserting the shop has the
        // money cannot be selected because a boolean was false. This arm used to print
        // the paid sentence, which is reachable whenever the cash helper disagrees with
        // the fold's `cod_placed` - the buyer told the shop has their money on an order
        // the log says is unpaid. An unpaid placed order gets the unpaid sentence.
        sentence = "We will start on this order when the payment goes through.";
      }
      break;
    case "packed":
    case "shipped":
    case "out_for_delivery":
      buyerUpdate = state.deliveryStatus === "Out for Delivery";
      sentence =
        DELIVERY_STEP_SENTENCE[state.deliveryStatus ?? ""] ??
        DELIVERY_STEP_SENTENCE.Ordered;
      break;
    case "delivered":
      sentence = "It arrived.";
      break;
    case "problem_reported":
      buyerUpdate = true;
      sentence = state.caseOpen
        ? "You reported a problem and a case is open on it. We will answer you on this page."
        : "You reported a problem with this order. We are looking at it.";
      break;
    case "refunded":
      buyerUpdate = !ctx.refundAmountReplacesRefusal;
      // The refund sentence is the status line here: the money is the outcome.
      sentence = ctx.refundAmountReplacesRefusal ? "" : refundLineFor("refunded", ctx.refundMethod ?? "card", { moneyBack: true });
      break;
    case "cancelled":
      buyerUpdate = ctx.cancelledBy === "buyer" || ctx.cancelledCause === "session_replaced" ||
        (ctx.cancelledCause === "shop_blocked" && !ctx.refundAmountReplacesRefusal && typeof ctx.cancelledRefunded === "boolean");
      // Their own cancellation first, then the cause, then the plain fact. The cause is the only
      // thing that separates a shop an operator closed from an order a newer checkout replaced,
      // and a buyer told only "This order was cancelled" has nothing to act on in either case.
      sentence =
        ctx.cancelledBy === "buyer"
          ? "You cancelled this order."
          : ctx.cancelledCause === "shop_blocked"
            ? // Leave out the older refund claim when the page shows the confirmed amount.
              ctx.refundAmountReplacesRefusal
              ? "The shop is no longer available, so this order was cancelled."
              : ctx.cancelledRefunded === false
                ? "The shop is no longer available, so this order was cancelled. Your refund is with us and has not gone through yet."
                : ctx.cancelledRefunded === true
                  ? "The shop is no longer available, so this order was cancelled. Your money is on its way back."
                  : "The shop is no longer available, so this order was cancelled."
            : ctx.cancelledCause === "session_replaced"
              ? "A newer checkout replaced this order, so it was cancelled."
              : ctx.cancelledCause === "intent_cancelled"
                ? "The payment didn't go through, so this order was cancelled. Nothing was charged."
                : ctx.cancelledCause === "cod_uncollected"
                  ? // The close #1545 writes: the parcel came, the cash did not, and a person ended
                    // the order. The buyer's own notification already says "Nothing was charged for
                    // it", and the sentence that brought them to this page must not be quieter
                    // than the message. It names the cash rather than the parcel because the line
                    // under it - "Your parcel arrived." - is the delivery fact, pushed from the
                    // fold's own `wasDelivered`.
                    "The cash for this order was never collected, so it was closed. Nothing was charged."
                  : "This order was cancelled.";
      break;
    case "closed_unpaid":
      // The same sentence the payment block prints for this state, so it carries the same code.
      key = "closed_unpaid";
      sentence = "This order closed without payment. Nothing was charged.";
      break;
  }

  // Above everything: a state derived from a log this build cannot fully read is
  // shown, but it is not presented as the whole truth.
  if (state.unknownKinds.length > 0) push(STATE_MAY_BE_BEHIND_LINE);

  // The money, when the fold did not already make it the status line. One arm per
  // money state, and the switch is exhaustive by construction: a state added to the
  // union without an arm here is a compile error, not a gate that suppresses the
  // column line while the view pushes nothing.
  // The partial state's pair comes back as two lines - the sentence and the line
  // under it - so the shape is a list rather than one string.
  for (const line of moneyLineOf(state, ctx, totalMinor)) {
    // The sentence above already named the chargeback, and this line's version of the same
    // cause is the second telling. The line's own fact - that no refund is coming from us -
    // is what the money block states with its figure, so nothing is lost by dropping it here.
    if (sentenceStatesChargeback && (line === CHARGEBACK_LOST_LINE || line === refundLineFor("disputed"))) {
      continue;
    }
    push(line);
  }

  // The arrival under an ended order. The parcel coming is a past fact, and an order that was
  // delivered and then ended - closed by a closer, or refunded through a case - must not drop
  // it: the buyer's parcel did come, and the status block is the only place that says so. The
  // line names the parcel rather than saying "It arrived." because directly under the refund
  // sentence that pronoun binds to the refund.
  // Delivered only, because the other step sentences are present tense about a parcel still
  // coming and would be false here; and only under an ended order, because when the headline is
  // delivered the sentence is already the status line and would repeat. It cannot collide with
  // REFUNDED_BEFORE_DELIVERY_LINE, which fires only when the parcel has not arrived.
  // The fold's own axis. The fallback is for a state that arrived over the wire from a service
  // deployed before the field existed: `order.state` is JSON and nothing validates it, and a
  // page reading `undefined === "cancelled"` would stop saying "Cancelled" on a cancelled
  // order. Re-deriving is the older answer, and it is only reached on that payload.
  //
  // `in`, not `??`: the fold can legitimately decide the axis is null, and `??` would treat
  // that decision as a missing field and recompute over it. A recompute that overrides a
  // decision is the shape this whole change removes, and the property check is what says
  // "the payload did not carry the field" rather than "the field was empty".
  const axis = "axis" in state ? state.axis : orderAxisOf(state);
  // Whether a delivery happened, from the fold's own field rather than from the column:
  // a cancellation replaces the column, and the parcel is still a fact about the order.
  if (state.wasDelivered && (axis === "cancelled" || state.headline === "refunded")) {
    push(ARRIVED_BEFORE_ORDER_ENDED_LINE);
  }

  // The step under a problem: the problem first, then where the parcel is.
  //
  // The sentence only, without the step's label. Under a problem the label does
  // nothing the sentence does not say, and "Shipped. It has left the shop." reads
  // as a status followed by a remark. The label belongs on the status line, where
  // it is the headline and the word is the point.
  if (state.headline === "problem_reported" && state.deliveryStatus) {
    const step = DELIVERY_STEP_SENTENCE[state.deliveryStatus];
    if (step) push(step);
  }

  // The delivery fact a refund demoted.
  //
  // Two conditions, and they answer different questions. The fold has to say where the parcel
  // is - a null step is the fold having no answer at all, and printing "refunded before it was
  // delivered" over that turns "nothing says it arrived" into "it never arrived". And the row's
  // own column may veto the claim, because the fold's step comes from the log and a delivery
  // that predates the log leaves the log saying "Ordered": on the row the live verifier
  // photographed, the column said Delivered while the log carried no delivered event, and the
  // buyer was told their refund came back before goods they had in fact received.
  //
  // The column is not the source here and does not decide the step: it cannot make the page say
  // the parcel arrived, it can only stop the page saying it never did.
  if (
    state.headline === "refunded" &&
    state.deliveryStatus != null &&
    state.deliveryStatus !== "Delivered" &&
    ctx.deliveryStatusColumn !== "Delivered"
  ) {
    push(REFUNDED_BEFORE_DELIVERY_LINE);
  }

  return {
    label: ORDER_HEADLINE_LABEL[state.headline],
    ...(key ? { key } : {}),
    sentence,
    buyerUpdate,
    lines,
  };
};

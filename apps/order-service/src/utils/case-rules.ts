// The rules a case follows, as pure functions: when the buyer may open one, what
// a decision is allowed to say, and which status changes exist. Kept out of the
// routes so each rule can be tested as a table instead of through a database, and
// so the sweep that decides a silent seller uses the same functions the admin
// route does.

import { isRefundState, stateOf } from "@packages/utils/refund-in-flight";
import { orderTotalMinorOf } from "@packages/utils/order-total-minor";

import { unset } from "@packages/libs/mongo/unset";
// Imported as well as re-exported: the case window counts the delivered clock from the
// product's own return window, so this file calls it, not just passes it on.
import {
  CASE_WINDOW_DAYS,
  REFUND_LIMIT_DAYS,
  returnWindowDaysOf,
} from "@packages/utils/return-window";
// The window shuts at the end of a Cairo day, and Cairo's offset is not a constant.
import { MARKETPLACE_TIME_ZONE, businessDayWindow } from "@packages/utils/day-window";

// The window and its default live in packages/utils/return-window, because
// product-service returns the same effective number to a buyer. Re-exported from
// here so every existing import keeps working unchanged.
export {
  CASE_WINDOW_DAYS,
  REFUND_LIMIT_DAYS,
  RETURN_WINDOW_DEFAULT_DAYS,
  returnWindowDaysOf,
} from "@packages/utils/return-window";

/** The seller's answer window. Past this, the buyer may open a case. */
export const CASE_UNLOCK_HOURS = 48;

// Row 221's two numbers, CASE_WINDOW_DAYS and REFUND_LIMIT_DAYS, are defined in
// packages/utils/return-window and re-exported above: the buyer's product page prints
// the same deadline the gate enforces, and a copy of the number in the UI could drift.

/** When a seller ships without naming a date, the promise is this far out. */
export const DEFAULT_ESTIMATED_DELIVERY_DAYS = 7;

/**
 * The furthest out a seller's own date may be.
 *
 * caseUnlockAt uses this date, so an estimate the seller picks is also the day a
 * not-received case unlocks. With no ceiling, a seller holding the money could
 * put that day years away - and a typo of 2027 for 2026 would do it by accident.
 * Sixty days covers a slow cross-border parcel; past that, the date is a lock
 * rather than a promise.
 */
export const MAX_ESTIMATED_DELIVERY_DAYS = 60;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The day a promise falls on, as a number.
 *
 * A date-only input ("2026-12-20") is stored at midday UTC. new Date() read it as
 * midnight UTC, so a buyer west of UTC formatted it as 19 Dec for a promise made
 * for the 20th, and a seller in a positive-offset zone picking today was refused
 * in the evening for a date that had "passed". Midday is the same calendar date
 * from UTC-11 to UTC+12, and the comparison below is by day, not by instant.
 */
export const promiseDateAtMidday = (input: unknown): Date | null => {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const parsed = new Date(dateOnly ? `${raw}T12:00:00.000Z` : raw);
  if (Number.isNaN(parsed.getTime())) return null;
  // A full timestamp is cut to its calendar date before it is stored. The seller
  // screen's date input sends a date and cannot send a time, but the route takes
  // the field straight from the body, so an API caller can - and a time stored
  // intact is one instant that reads as a different date east or west of UTC,
  // which is the invariant this function exists to keep.
  return dateOnly ? parsed : middayUtc(parsed);
};

export const utcDayStart = (date: Date): number =>
  Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());

/** The middle of the promise's own day, so one date reads the same everywhere. */
export const middayUtc = (date: Date): Date => new Date(utcDayStart(date) + 12 * 60 * 60 * 1000);

/**
 * Why a seller's date cannot be the promise, or null when it can. Refused where
 * the promise is made, so every stored estimate means the same thing to every
 * reader instead of caseUnlockAt quietly ignoring the ones that are absurd.
 */
export const promiseDateRefusal = (input: { given: Date; shippedAt: Date }): string | null => {
  const day = utcDayStart(input.given);
  const today = utcDayStart(input.shippedAt);
  if (day < today) {
    return "The estimated delivery date has already passed.";
  }
  if (day > today + MAX_ESTIMATED_DELIVERY_DAYS * DAY_MS) {
    return `An estimated delivery date more than ${MAX_ESTIMATED_DELIVERY_DAYS} days away is not a promise: the buyer could not open a not-received case until then. Choose a date within ${MAX_ESTIMATED_DELIVERY_DAYS} days.`;
  }
  return null;
};

/** The admin's request to the seller, and the silence that decides the case. */
export const ADMIN_REQUEST_HOURS = 48;

export const CASE_TYPES = ["not_received", "damaged", "not_as_described", "other"] as const;
export type CaseType = (typeof CASE_TYPES)[number];

export const DECISION_OUTCOMES = [
  "full_refund",
  "partial_refund",
  "no_refund",
  "replacement",
] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];
/**
 * The decisions that keep an order's money where it is.
 *
 * Two of the four, and each for its own reason. `no_refund` kept the money: the claim failed, the
 * sale stands, and a cancel would pay the buyer for an order an operator decided they had no
 * claim on. `replacement` refunded nothing and owes goods: a cancel would pay the money back and
 * still leave the replacement owed, which is both outcomes at once. The two refunding outcomes are
 * deliberately absent - a decision that refunded writes a refund status on the order, and the
 * cancel route already refuses every one of those states with its own sentence.
 *
 * Asked through `caseStanding(...).keepsMoney` below. Two other names for the same pair -
 * DECISION_OUTCOMES_THAT_BLOCK_CANCEL and decisionBlocksCancel - lived here with no caller, and a
 * second copy of the vocabulary is how two readers come apart; they are gone.
 */
export const PROTECTED_OUTCOMES = ["no_refund", "replacement"] as const;

/**
 * What the buyer is told when a cancel is refused because of the decision.
 *
 * It has to name the decision: the open-case sentence can never fire here, because the
 * decision is what cleared the mark it reads, and "packed" or "delivered" describes where the
 * parcel is rather than why the money cannot move. An outcome this code does not know still
 * refuses, and says only that a case was decided, which is the one thing that is certain.
 */
export const cancelRefusedByDecisionSentence = (outcome?: string | null): string => {
  // "Decided against a refund", not "decided with no refund": the second reads as a decision
  // that simply did not involve a refund, which suggests one is still coming. And it ends at
  // the case page rather than saying "here", because there is no other cancel button for the
  // buyer to go looking for.
  if (outcome === "no_refund") {
    return "The case on this order was decided against a refund, so the order cannot be cancelled. You can read the decision on your case.";
  }
  if (outcome === "replacement") {
    return "The case on this order was decided in favour of a replacement, so the order cannot be cancelled. You can read the decision on your case.";
  }
  return "The case on this order has been decided, so the order cannot be cancelled. You can read the decision on your case.";
};

/**
 * The refusal when the question itself could not be answered.
 *
 * The cancel reads the order's decided cases before it moves any money, and a read that fails
 * refuses rather than allows - but it must not borrow the decided sentence, which asserts a
 * decision the failed read never saw. This one says only what happened, and what the buyer can
 * do about it: nothing is wrong with their order, and trying again is the answer.
 */
export const cancelRefusedUnverifiedSentence = (): string =>
  "We could not check whether a case on this order has been decided, so it cannot be cancelled right now. Nothing has changed on the order; try again in a moment.";

/**
 * The refusal when a case on the order was read, and nothing here can say what it means.
 *
 * Not the read-failed sentence above: that one says the check could not be made and invites a
 * retry, and both halves of that would be false here. The row was read, and reading it again
 * answers the same thing for ever. What is true is that a person has to look at the case, so the
 * sentence says that, and the reassurance about the order - which is true, the route refuses
 * before it moves anything - stays.
 */
export const cancelRefusedUnreadableCaseSentence = (): string =>
  "A case on this order is in a state we cannot read, so the order cannot be cancelled until someone looks at it. Nothing has changed on the order.";

// The vocabulary and the clause text live in @packages/utils/refund-copy, which is the
// module the buyer's page also reads: it cannot import from apps, and the page must not
// drag this service's mongo dependency into the browser bundle to read four strings.
// Their own doc sits with them there, once. Re-exported here so every server import of
// them keeps one address.
export { NO_REFUND_REASONS, noRefundReasonClause } from "@packages/utils/refund-copy";
export type { NoRefundReason } from "@packages/utils/refund-copy";

// The statuses and their own doc live in @packages/utils/case-status, which the buyer's
// page and the buyer's payload type can also read. Re-exported here so every server
// import of them keeps one address, and so there is one list rather than a copy per
// reader.
import { CASE_STATUSES, type CaseStatus } from "@packages/utils/case-status";
// Imported and re-exported rather than re-exported alone: this file names CaseStatus in its
// own transition table, and a bare `export ... from` does not put the name in scope.
export { CASE_STATUSES, type CaseStatus };

import {
  isCancelledAfterPaymentReconciliation,
  isDisputeReconciliation,
  refundRecordedOnOrder,
} from "@packages/utils/reconciliation-reason";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * When "Open a case" unlocks for a help request.
 *
 * For a damaged or not-as-described claim that is 48 hours after the ask, which
 * is the seller's window to answer. A not-received claim also needs the estimated
 * delivery date to have passed, so the unlock is the later of the two: telling a
 * buyer their parcel is missing before it was due would be a claim the calendar
 * has not earned.
 */
export const caseUnlockAt = (input: {
  helpCreatedAt: Date;
  type: string;
  estimatedDeliveryAt?: Date | null;
}): Date => {
  const afterSellerWindow = input.helpCreatedAt.getTime() + CASE_UNLOCK_HOURS * HOUR;
  if (input.type !== "not_received") return new Date(afterSellerWindow);
  const due = input.estimatedDeliveryAt ? input.estimatedDeliveryAt.getTime() : 0;
  return new Date(Math.max(afterSellerWindow, due));
};

export type EligibilityReason =
  | "no_help_request"
  | "locked"
  | "past_window"
  | "past_refund_limit"
  | "order_cancelled"
  | "order_refunded"
  // A refund came back for part of the order. It carries the same status column as a
  // whole-order refund and the same refusal, but the words cannot be the same: "already
  // refunded" over a part refund tells the buyer the whole order's money came back.
  | "order_partially_refunded"
  | "order_refund_owed"
  | "order_refund_in_flight"
  | "order_disputed"
  | "case_already_open"
  | "case_already_decided"
  | "funds_frozen"
  | "no_estimate"
  | "in_transit"
  // A cancelled order whose card payment was captured and never refunded: the money is with
  // the platform, so "nothing to claim for" is false. Not an open door to a case - one person
  // already owns that money in the reconciliation queue - but a sentence that is true.
  | "order_cancelled_money_held";

/**
 * What the buyer is told about a refusal, kept next to the reason that produces
 * it.
 *
 * The copy lives here so a screen cannot invent its own wording for the same
 * state - two copies of a buyer-facing sentence is how the two drift apart
 * (row 834). Two of the refusal messages in the controllers end by telling the
 * buyer to contact support, and the buyer's app has no support route, so the
 * sentences here end where the truth ends.
 */
export const BUYER_REASON_SENTENCES: Record<EligibilityReason, string> = {
  // This one prints on two surfaces with different controls: the order page, beside the button
  // that sends the message, and the case page's waiting panel, which has no such button. So it
  // states the rule and names no control - true on both - rather than instructing a click that
  // only one of them can take. Row 3019's shape, one surface out.
  no_help_request: "A case opens 48 hours after you first message the seller about this order.",
  locked: "A case opens 48 hours after you first message the seller, or once the parcel was due.",
  past_window: "The window for opening a case on this order has closed.",
  past_refund_limit:
    "This order is past the 180 days in which a refund can be paid, so a case on it could not end in one.",
  order_cancelled: "This order was cancelled, so there is nothing to claim for.",
  // The cancellation took money that has not come back. Saying "nothing to claim for" over it
  // told the buyer the opposite of where their money is: it is with us, and the webhook that
  // found it has already told a person to decide. The sentence says both facts and promises no
  // route it cannot show, because the decision on this money is not a buyer's case.
  order_cancelled_money_held:
    "Your payment for this cancelled order is with us and has not been refunded. A person is reviewing it, so a case cannot be opened for it.",
  order_refunded: "This order was already refunded.",
  // The part refund: the money that came back is less than the order cost, so the
  // whole-order sentence above is false on this row. It names the contact page because
  // that is the one route every screen reaches, and it promises no control the buyer's
  // app does not have (the doctrine in case-open-refusals.ts).
  order_partially_refunded:
    "Part of this order was already refunded, so a case cannot be opened for the rest of it. Use the contact page if something is still wrong with it.",
  // A hand payout that is owed is not a refund that happened. The gate refuses the
  // second case either way - one refund decision per order is the rule - but a cash
  // buyer waiting on a transfer that has not been sent was told "already refunded",
  // which says the money came back when it has not. Row 1460 wrote these words for
  // manual_pending and its comment here said the other refund states keep the sentence
  // that is true of them. That was false, in this vocabulary's own words two files
  // away: order-status.ts puts "manual" and "manual_pending" in one class, both being
  // refunds "the provider would not send", so `manual` fell through to "already
  // refunded" over money a person still has to send. Both states take these words now,
  // and the two that are not a payout have sentences of their own.
  order_refund_owed:
    "This order already has a refund approved and it is being paid out by hand, so you cannot open another case.",
  // The other state that is not an answer about the money. "pending" is a refund the
  // job is retrying (order-status.ts): the provider has it and has not paid it out, so
  // the money is neither back nor owed by hand. Saying "already refunded" over it told
  // the buyer the money had come back while the same screen said how much was not yet
  // back. It says what is happening and promises nothing the app cannot show.
  order_refund_in_flight:
    "A refund on this order is on its way back to you and has not arrived yet, so a case cannot be opened for it while it is being sent.",
  // A disputed order is not a refunded one: the buyer's bank is taking the payment
  // back, so there is nothing here for a case to claim and nothing of ours to wait
  // for. Saying "already refunded" over a chargeback told the buyer the opposite of
  // what is happening to their money (row 1104).
  order_disputed: "Your bank has taken this payment back through a chargeback, so a case cannot be opened for it.",
  case_already_open: "This order already has a case open.",
  // Row 1185: the case on this order is over, and a new one would be a second window on
  // a question already answered. The sentence stops at the two facts the order can show.
  // It names no way back on purpose: reopening is an admin control that refuses when money
  // went out, and the buyer's app has no route to ask for one, so a decided case is a dead
  // end for the buyer today. "Can be reopened" would send them looking for a control that
  // is not on their screen, or believing someone had already picked it up.
  case_already_decided:
    "This order already has a case that was decided. A second case cannot be opened for it.",
  funds_frozen: "This order already has money held for a case.",
  // Both of these print on the case page's waiting panel, where the buyer has asked, cannot open a
  // case, and has no message control on the screen - so each ends with the one destination that is
  // on every surface at both widths. The route's own map used to carry a second copy of these two
  // sentences, which is how one of them ended up with the exit and the other without it (row 834).
  no_estimate:
    "This order has no delivery date yet, so a case for a parcel that never arrived cannot open. Use the contact page if the parcel is late.",
  // Nothing advances a stalled shipment: no job treats a parcel as lost, so the
  // old second half promised an unlock that never comes.
  in_transit:
    "The carrier still has this parcel, so a case cannot open yet. Once the parcel is marked delivered you can open a case; use the contact page if it is already late.",
};

export const buyerReasonSentence = (reason?: string | null): string | null =>
  reason && reason in BUYER_REASON_SENTENCES
    ? BUYER_REASON_SENTENCES[reason as EligibilityReason]
    : null;

export type Eligibility = {
  allowed: boolean;
  reason?: EligibilityReason;
  /**
   * When it unlocks, for the countdown the buyer sees. Only set when locked.
   *
   * Null on a refusal that has no date to wait for - a parcel the carrier still
   * holds unlocks when the carrier moves it, not when a calendar says so, and a
   * past date returned here would be a countdown the buyer cannot act on.
   */
  unlockAt?: Date | null;
};

/**
 * When the case window on an order closes (row 221).
 *
 * The later of the estimated delivery date plus 30 days and the day the parcel actually
 * arrived plus the product's own return window, capped by the 180-day refund limit. Two
 * clocks rather than one because a late delivery must never shorten a buyer's right to
 * dispute it: on the estimate alone, a parcel that arrived 25 days late left a 7-day
 * product five days to complain in, and one that arrived after the 30 days had closed left
 * none.
 *
 * Which clock wins is decided by the lateness, not by the window: the delivered clock takes
 * over once the parcel is later than 30 days minus the window - 23 days for a 7-day
 * product, any lateness at all for a 30-day one - so a 7-day product delivered 25 days late
 * closes at the estimate + 32 rather than + 30. `null` when neither date is known, which
 * leaves the window open rather than silently expired - the same answer the estimate-only
 * rule gave with nothing to count from.
 */
/**
 * The instant the platform can no longer pay a refund, counted from the transaction.
 *
 * Row 221's number, in one place. The window function caps its date with it, the gate refuses
 * on it, and the buyer's screens are told it so that a buyer with no estimate is told which
 * clock is actually running - three readers of one instant rather than three sums of the same
 * constant. Null when the order has no placement date to count from, which is the same absence
 * the gate treats as "no limit to apply" rather than "no limit".
 */
export const refundLimitAtForOrder = (order?: { createdAt?: Date | null } | null): Date | null =>
  order?.createdAt ? new Date(order.createdAt.getTime() + REFUND_LIMIT_DAYS * DAY) : null;

/**
 * The last moment of the day the window runs out on, in Cairo.
 *
 * The stored dates are midday UTC, so the arithmetic lands at 14:00 Cairo on the day the
 * buyer is shown. Closing the window there refused a buyer who read "the last day to open
 * one is 9 April" in the morning and came back that evening: the date was honest about
 * which day and false about how much of it, which is the worst direction for this to be
 * wrong in. The policy pages say "within 30 days after the estimated delivery date", and a
 * day is a day, so the window shuts at the end of that day rather than at the instant the
 * storage convention happened to produce.
 *
 * Cairo rather than UTC because the printed date is the Cairo date - midday UTC is 14:00 in
 * Cairo, the same calendar day - and because the buyer reading it is there. The offset is
 * read from the timezone database at the instant that matters, so the summer offset does not
 * need remembering (packages/utils/day-window.ts explains why a hardcoded +2 is wrong).
 */
export const caseWindowClosesAt = (input: {
  estimatedDeliveryAt?: Date | null;
  deliveredAt?: Date | null;
  returnWindowDays?: number | null;
  placedAt?: Date | null;
}): Date | null => {
  const estimateAt = input.estimatedDeliveryAt
    ? input.estimatedDeliveryAt.getTime() + CASE_WINDOW_DAYS * DAY
    : null;
  const deliveredAt = input.deliveredAt
    ? input.deliveredAt.getTime() +
      returnWindowDaysOf({ returnWindowDays: input.returnWindowDays }) * DAY
    : null;
  // The sale is the third arm, and it is the one that stops the window being shortenable. The
  // delivered arm reads the seller's own delivery stamp: a seller who stamps early starts the
  // return window early, and the buyer's time to complain shrinks with it. Counting from the sale
  // as well means the window can never close sooner than the return window after the buyer paid,
  // whatever the seller writes - and the delivered arm stays, so a parcel that arrives late still
  // extends the window rather than being cut off by a clock that ran while it was in transit. The
  // later of the three is the only one that cannot shorten anything.
  //
  // The sale arm applies only when there IS a delivery, because it exists to floor the seller's
  // stamp and nothing else: an undelivered order with no estimate keeps the behaviour it has - the
  // window stays open and the 180-day refund limit is the only clock - rather than gaining a
  // fourteen-day expiry nobody decided on.
  const placedAt =
    input.placedAt && deliveredAt !== null
      ? input.placedAt.getTime() + returnWindowDaysOf({ returnWindowDays: input.returnWindowDays }) * DAY
      : null;
  const open = Math.max(estimateAt ?? -Infinity, deliveredAt ?? -Infinity, placedAt ?? -Infinity);
  if (!Number.isFinite(open)) return null;
  // The window's own last day, and then the end of that day in Cairo.
  const closesAt = businessDayWindow(new Date(open), MARKETPLACE_TIME_ZONE).end;
  // The refund limit stays a ceiling at its own instant and is never stretched to a day's
  // end: it is a money rule about when a refund can still be paid, not part of the window,
  // and the route refuses on it separately. When it binds, the buyer is refused there
  // whatever this says, so the honest answer is the earlier of the two.
  const limitAt = refundLimitAtForOrder({ createdAt: input.placedAt ?? null });
  return limitAt === null ? closesAt : new Date(Math.min(closesAt.getTime(), limitAt.getTime()));
};

/**
 * The closing date for one order, from the order row and the product's window.
 *
 * The one place the deadline is worked out. The gate below reads it to decide whether the
 * window has passed, and the help route answers the buyer's screen with it, so the date a
 * buyer reads and the date that refuses them are one fact: a change to the window moves
 * the page with it, without anyone remembering to look for a second copy of the number.
 */
export const caseWindowClosesAtForOrder = (
  order?:
    | {
        estimatedDeliveryAt?: Date | null;
        deliveredAt?: Date | null;
        createdAt?: Date | null;
      }
    | null,
  returnWindowDays?: number | null,
): Date | null =>
  caseWindowClosesAt({
    estimatedDeliveryAt: order?.estimatedDeliveryAt ?? null,
    deliveredAt: order?.deliveredAt ?? null,
    returnWindowDays: returnWindowDays ?? null,
    placedAt: order?.createdAt ?? null,
  });

/**
 * Whether the money that came back on this order is less than the order cost.
 *
 * A refund that came back for part of the order leaves the same `refundStatus` on the column as
 * a whole-order refund - the money moved, so the column is set - and the refusal below was
 * therefore printing "already refunded" over a row where part of the money never came back. The
 * two figures that tell them apart are already on the row: `refundedMinor` is what was refunded,
 * `total` is what the order cost. The total is priced by `orderTotalMinorOf`
 * (`@packages/utils/order-total-minor`), which answers NaN for a read that carries no figure
 * rather than zero: a row with no total keeps the whole-order sentence, because NaN fails both
 * comparisons below and this predicate never claims a partial it cannot measure.
 *
 * Shared rather than written twice: `helpRequestRefusal` asks the same question on the message
 * door, and two predicates for one sentence is how the two surfaces came to disagree before.
 */
export const isPartiallyRefunded = (
  order?: { refundedMinor?: number | null; total?: number | null } | null,
): boolean => {
  const refundedMinor = Number(order?.refundedMinor ?? 0);
  const totalMinor = orderTotalMinorOf(order?.total);
  // `totalMinor > 0` is false for NaN, which is what the module answers for a total it cannot
  // price, so an unmeasurable row falls through to the whole-order sentence.
  return refundedMinor > 0 && totalMinor > 0 && refundedMinor < totalMinor;
};

/**
 * Whether a case may open now. Every refusal names its reason, because the buyer
 * is shown why: a dead button with no sentence is the thing this replaces.
 */
export const caseEligibility = (input: {
  order?: {
    status?: string | null;
    refundStatus?: string | null;
    /**
     * The dispute stamp. The chargeback handler writes "disputed" only on an order that
     * carries no other refund state; an order already at pending, manual or
     * manual_pending keeps its status and gets this stamp instead, so the gate has to
     * read both or it describes a clawback as a refund (row 1104).
     */
    needsReconciliationAt?: Date | null;
    reconciliationReason?: string | null;
    reconciliationKind?: string | null;
    /** Read by refundRecordedOnOrder: an amount is a refund on the record even with no status. */
    refundedMinor?: number | null;
    /**
     * What the order cost, in the currency's units. The column is a Float, and it is priced by
     * `orderTotalMinorOf` (`@packages/utils/order-total-minor`) rather than by an inline
     * conversion: that module exists because three copies of `Math.round(Number(total ?? 0) * 100)`
     * each read an absent total as zero, since `Number(null)` is 0. Read beside `refundedMinor`
     * so a part refund can be told from a whole-order one.
     */
    total?: number | null;
    fundsFrozenAt?: Date | null;
    estimatedDeliveryAt?: Date | null;
    deliveryStatus?: string | null;
    /** Row 221: the day the parcel actually arrived, when the carrier said so. */
    deliveredAt?: Date | null;
    /** Row 221: when the order was placed, which is what the 180-day limit counts from. */
    createdAt?: Date | null;
  } | null;
  /**
   * Row 221. The return window of the product on this order, resolved by the caller
   * because this file is pure and the window lives on the product. Absent means the
   * product's own default, which is what returnWindowDaysOf already answers.
   */
  returnWindowDays?: number | null;
  helpRequest?: { createdAt: Date; type: string; caseOpenedAt?: Date | null } | null;
  /**
   * A case on this order that is still open, read from order_cases by the caller.
   *
   * The flag on the help request only says "this request has been answered by a
   * case". It says nothing about the order, and an order can carry more than one
   * request: a buyer who asks twice gets a second request with no flag, and the
   * route would open a second case on an order that already has one. The read is
   * the caller's because this file is pure; what belongs here is the rule that an
   * open case on the order refuses another, whatever the request says.
   */
  openCase?: { id: string } | null;
  /**
   * A case on this order that has been decided, read from order_cases by the caller.
   *
   * Row 1185. An open case refuses another, and a decided one left the order looking
   * like one that never had a case: the flag on the request says only that this request
   * was answered, the freeze is cleared on decision, and an order whose decision took no
   * money carries no refundStatus to trip the refund refusal - so a fresh help request
   * passed the gate and the buyer got a second window on a question already answered.
   * The gate refuses a new case whatever its type, and the sentence states the two facts
   * and promises nothing beyond them: the app has no buyer-facing route to ask for the
   * case to be looked at again, so it does not pretend there is one.
   *
   * Read after the open case and before the request's own flag. The flag is written once,
   * when the request opens the case, and nothing clears it, so the request that opened a
   * now-decided case still carries it: checking the flag first answered
   * "case_already_open" - and the buyer's case page prints that sentence - for a case
   * that is over. The status read here is the live truth about whether a case is
   * running, which makes the flag the redundant check of the two, and the flag is kept
   * as it is because it records which request opened the case.
   */
  decidedCase?: { id: string; status?: string | null; decidedAt?: Date | null } | null;
  now: Date;
}): Eligibility => {
  const { order, helpRequest, now } = input;
  if (!helpRequest) return { allowed: false, reason: "no_help_request" };
  if (order?.status === "Cancelled") {
    // Two different facts behind one status. A cancellation that took no money has nothing to
    // claim; one whose card was captured and never refunded has the buyer's money with us, and
    // the reconciliation queue already owns the decision, so the case gate still refuses - in
    // words that are true of it (packages/utils/reconciliation-reason.ts, the stamp the paid
    // -intent webhook arm writes).
    // A refund whose money came back - or is on its way, or is the bank's - makes the sentence that
    // says it is still with us untrue of that row. A refund state where a person still has to send
    // the money (`manual`, `manual_pending`, `failed`) does not: the stamp and the status describe
    // the same money, still here, and the row keeps the sentence that says so.
    const moneyHeld = isCancelledAfterPaymentReconciliation(order) && !refundRecordedOnOrder(order);
    return {
      allowed: false,
      reason: moneyHeld ? "order_cancelled_money_held" : "order_cancelled",
    };
  }
  // The refusal is the same for every refund state - a case cannot open on an order
  // whose refund is already decided, owed, in flight or taken back - but the words
  // cannot be. "Disputed" is the bank pulling the money out, which is the one state
  // where "already refunded" says the opposite of what is happening, so it carries
  // its own reason and its own sentence.
  if (stateOf(order?.refundStatus) === "disputed") return { allowed: false, reason: "order_disputed" };
  // The bank taking the payment back, on an order that kept its own refund state: the
  // dispute handler stamps those rather than overwriting them, and the stamp is the only
  // record that a chargeback is running.
  if (isDisputeReconciliation(order)) {
    return { allowed: false, reason: "order_disputed" };
  }
  // The state is named rather than left to the general refusal below, because the
  // words are not the same: manual_pending is money approved and not yet sent, and
  // "already refunded" over it tells the buyer the opposite of where their money is.
  // Read by the value and not by "not refunded", so a refund state added later keeps
  // the sentence that is true of it until someone writes its own.
  // `manual` is the same class as manual_pending - a refund the provider would not send,
  // so a person sends it - and it said "already refunded" until this cut: one state was
  // named and the general refusal below was left to cover the other, which is how a
  // sentence that is false for two states came to be written for one of them.
  if (isRefundState(order?.refundStatus, ["manual_pending", "manual"])) {
    return { allowed: false, reason: "order_refund_owed" };
  }
  // A refund the job is retrying: the provider has the money and has not paid it out.
  if (stateOf(order?.refundStatus) === "pending") return { allowed: false, reason: "order_refund_in_flight" };
  if (order?.refundStatus) {
    // The same refusal either way - one refund decision per order is the rule - but not the
    // same sentence. A part refund reaches here with a status set and money still the buyer's,
    // and "already refunded" over it is a claim about the whole order that this row cannot make.
    if (isPartiallyRefunded(order)) return { allowed: false, reason: "order_partially_refunded" };
    return { allowed: false, reason: "order_refunded" };
  }
  // A running case speaks first: it is the state a buyer can still act on today.
  if (input.openCase) return { allowed: false, reason: "case_already_open" };
  // Then the decided case, before the request's own flag and before the freeze. The flag
  // only records that a request opened a case and nothing clears it, so after a decision
  // the request that opened the case still carries it and would answer "a case is open"
  // for a case that is over - which is the sentence the buyer's page prints. The freeze is
  // cleared when the decision is written, so it cannot describe a decided case either.
  // "closed" counts as decided too, and nothing in this tree writes it: a decided case rests
  // at decided, and a closed row can only come from outside this code. Neither is open.
  if (input.decidedCase) return { allowed: false, reason: "case_already_decided" };
  // The flag keeps its guard for the one state it can still be reached in: a request
  // marked caseOpenedAt with no case row at all, which is a data fault and not a buyer's
  // situation.
  if (helpRequest.caseOpenedAt) return { allowed: false, reason: "case_already_open" };
  if (order?.fundsFrozenAt) return { allowed: false, reason: "funds_frozen" };

  // A not-received case is a claim that the promise was broken, so the promise has
  // to exist. Without an estimate the unlock fell back to the seller's 48 hours
  // alone and the 30-day window never closed - the case could open while the parcel
  // was still moving, at any age of the order. orders.estimatedDeliveryAt carries a
  // source and a platform default, so requiring it is realistic; its absence is a
  // data fault, and a refusal is still the honest answer to it.
  if (helpRequest.type === "not_received") {
    if (!order?.estimatedDeliveryAt) return { allowed: false, reason: "no_estimate" };
    // And a parcel that is visibly still moving is not a parcel that failed to
    // arrive, whatever the date says. These two are the states where the carrier
    // has it; Packed is not in transit yet, and Delivered is the carrier saying it
    // arrived.
    if (order.deliveryStatus === "Shipped" || order.deliveryStatus === "Out for Delivery") {
      // No countdown: the date has passed, and what the buyer is waiting for is the
      // carrier's next scan. unlockAt stays null rather than the past estimate.
      return { allowed: false, reason: "in_transit", unlockAt: null };
    }
  }

  const unlockAt = caseUnlockAt({
    helpCreatedAt: helpRequest.createdAt,
    type: helpRequest.type,
    estimatedDeliveryAt: order?.estimatedDeliveryAt ?? null,
  });
  if (now.getTime() < unlockAt.getTime()) return { allowed: false, reason: "locked", unlockAt };

  // Row 221. The hard limit first: past 180 days from the transaction no refund can be
  // paid, so a case that could only be refused at the end is refused on the day.
  const limitAt = refundLimitAtForOrder(order);
  if (limitAt && now.getTime() > limitAt.getTime()) {
    return { allowed: false, reason: "past_refund_limit" };
  }
  // Then the window, which is the later of the two clocks and already carries the cap.
  const closesAt = caseWindowClosesAtForOrder(order, input.returnWindowDays ?? null);
  if (closesAt && now.getTime() > closesAt.getTime()) {
    return { allowed: false, reason: "past_window" };
  }
  return { allowed: true };
};

/**
 * Why an order's money may not be touched by the ordinary refund and cancel paths.
 *
 * An open case holds the money: the case decision is the only path that may refund
 * it. Without this, the cancel route refunds under `order-refund-<orderId>` while
 * the case refunds under `case-refund-<caseId>`, and neither key dedupes the other,
 * so a card order gets two real refunds.
 */
export const caseHoldsTheMoney = (order?: {
  fundsFrozenAt?: Date | string | null;
  openCaseId?: string | null;
} | null): string | null => {
  if (!order) return null;
  if (order.fundsFrozenAt || order.openCaseId) {
    return "A case is open on this order, so its money is held. It can only be refunded by that case's decision.";
  }
  return null;
};

/**
 * The where clause for "no case is holding this order's money".
 *
 * Every query that would refund or close an order unattended has to carry it, or
 * the query picks up an order whose money a case owns and pays the buyer a second
 * time. Mongo matches a plain null against nothing when the column was never
 * written, so both arms are needed; the clause goes in an AND list so it cannot
 * collide with an OR the query already has.
 */
export const noCaseHoldsTheMoney = () => ({
  AND: [unset("fundsFrozenAt"), unset("openCaseId")],
});

export type DecisionCheck =
  | { ok: true; amountMinor: number; refunds: boolean }
  | {
      ok: false;
      reason: "unknown_outcome" | "amount_not_positive" | "amount_above_total" | "nothing_left";
    };

/**
 * What a decision is allowed to say, and the one amount it stands for.
 *
 * Amounts are minor units throughout, the unit the provider charges and the
 * ledger writes, so nothing here can round a refund. A full refund ignores any
 * amount that came with it: the order's own total is the only correct number, and
 * accepting a different one would let a caller refund more than the order.
 */
export const validateDecision = (input: {
  outcome: string;
  amountMinor?: number | null;
  orderTotalMinor: number;
  /** What earlier decisions on this order already refunded, in minor units. */
  alreadyRefundedMinor?: number;
}): DecisionCheck => {
  // Every cap is against what is left, not against the order total: two cases on
  // one order must not refund more than the buyer paid between them.
  const already = Math.max(0, Math.round(input.alreadyRefundedMinor ?? 0));
  const remaining = Math.max(0, input.orderTotalMinor - already);
  if (!(DECISION_OUTCOMES as readonly string[]).includes(input.outcome)) {
    return { ok: false, reason: "unknown_outcome" };
  }
  if (input.outcome === "full_refund") {
    // Nothing left is not a bad amount: the order is already refunded in full,
    // and telling an admin who asked for the rest of an order that "a partial
    // refund needs an amount above zero" is a wrong sentence about a right
    // refusal.
    if (remaining <= 0) return { ok: false, reason: "nothing_left" };
    return { ok: true, amountMinor: remaining, refunds: true };
  }
  if (input.outcome === "partial_refund") {
    const amount = input.amountMinor;
    if (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0) {
      return { ok: false, reason: "amount_not_positive" };
    }
    if (amount > remaining) return { ok: false, reason: "amount_above_total" };
    return { ok: true, amountMinor: amount, refunds: true };
  }
  // no_refund and replacement move no money, so any amount sent is ignored.
  return { ok: true, amountMinor: 0, refunds: false };
};

/**
 * A line of the order a decision can name.
 *
 * The money is read from the line the order holds, not from the product: `price`
 * is what this line was sold at, which is what a refund is measured against, and
 * a product can be re-priced or deleted long before anyone decides the case.
 */
export type DecisionLine = {
  id: string;
  productId: string;
  quantity: number;
  price: number;
};

/**
 * One line's share of a refund, in minor units: the shape a decision stores.
 *
 * `lineId` says which line came back, `productId` says whose product it is, and
 * `amountMinor` is the money that line took off the shop. It is deliberately the
 * shape a ledger wants - one debit per line, in the unit the ledger writes - so
 * the record a decision leaves behind is the record a wallet ledger can read,
 * rather than a number it would have to split again from an order that has moved
 * on since.
 */
export type DecisionLineAllocation = {
  lineId: string;
  productId: string;
  amountMinor: number;
};

export type DecisionLinesCheck =
  | { ok: true; allocations: DecisionLineAllocation[] }
  | {
      ok: false;
      reason: "lines_required" | "unknown_line" | "amount_above_lines";
      /** What the named lines still hold, in minor units, so the refusal can say it. */
      capMinor: number;
    };

/**
 * What the buyer actually paid for each line.
 *
 * `order.total` is what the buyer was charged, rounded once for the order, and it
 * is the line subtotal minus the coupon (resolve-cart-pricing.ts). The lines hold
 * gross prices, so the two differ on every coupon order, and a refund of a line
 * cannot give back more than the buyer handed over for it.
 *
 * The difference is allocated across the lines by value, because that is all the
 * order's own record supports: it stores the shop's discount as one number and
 * not which lines it landed on. Where a coupon discounted only some products the
 * split is therefore an allocation rather than a fact, and the sum is exact even
 * when the per-line figures are not - the same trade the card itself makes, named
 * rather than hidden.
 */
export const linePaidMinor = (
  lines: DecisionLine[],
  orderTotalMinor: number,
): Map<string, number> => {
  // The shares come from the same splitter the refund itself uses, and that is the
  // point of routing it through here rather than rounding each line on its own: a
  // line's share rounded alone can leave the shares a piaster under the order
  // total, and a full refund - which is the order's whole remaining total - would
  // then be refused for being a piaster above what its own lines are worth. Three
  // lines at 33.33, 33.33 and 33.34 on an order worth 80.00 are that case: each
  // share rounds to 26.66, 26.66 and 26.67, and the cap reads 79.99.
  //
  // A free order (every line at zero) has nothing to allocate: every line paid
  // zero, and a refund of it can only be zero.
  return splitByWeightMinor(
    orderTotalMinor,
    lines.map((line) => ({ id: line.id, weight: Math.round(line.price * line.quantity * 100) })),
  );
};

/**
 * Splits an amount over weighted lines in whole piasters, losing none and
 * inventing none.
 *
 * Rounding each line on its own would leave the parts a piaster or two away from
 * the amount that was actually refunded, and a card built from the parts would
 * carry that difference for as long as the order exists. So the floors are taken
 * first and the remainder is handed out one piaster at a time to the largest
 * fractional parts; ties go to the lower line id, so the same decision always
 * splits the same way and a replayed one cannot land differently.
 */
const splitProportionallyMinor = (
  amountMinor: number,
  weights: Array<{ id: string; weight: number }>,
): Map<string, number> => {
  const split = new Map<string, number>();
  for (const row of weights) split.set(row.id, 0);
  const amount = Math.max(0, Math.round(amountMinor));
  const totalWeight = weights.reduce((sum, row) => sum + Math.max(0, row.weight), 0);
  if (amount === 0 || totalWeight <= 0) return split;

  const parts = weights.map((row) => {
    const raw = (amount * Math.max(0, row.weight)) / totalWeight;
    const floor = Math.floor(raw);
    return { id: row.id, floor, fraction: raw - floor };
  });
  let left = amount - parts.reduce((sum, part) => sum + part.floor, 0);
  const byFraction = [...parts].sort(
    (a, b) => b.fraction - a.fraction || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const part of byFraction) {
    if (left <= 0) break;
    part.floor += 1;
    left -= 1;
  }
  for (const part of parts) split.set(part.id, part.floor);
  return split;
};

/**
 * Splits an amount over lines in whole piasters, by weight.
 *
 * Up to what the weights are worth, this is a proportional split. Past that, every
 * line first takes its own weight and the rest is split by the same rule on top.
 *
 * The second arm is not decoration. A refund can be a piaster above the lines it
 * names - the order's total is rounded once and the line prices are rounded one by
 * one - and a full refund is the order's whole remaining total. Dropping that
 * piaster left a full refund refused for being more than its own lines held, which
 * is exactly the defect this whole function exists to prevent.
 */
const splitByWeightMinor = (
  amountMinor: number,
  weights: Array<{ id: string; weight: number }>,
): Map<string, number> => {
  const totalWeight = weights.reduce((sum, row) => sum + Math.max(0, row.weight), 0);
  const amount = Math.max(0, Math.round(amountMinor));
  if (amount === 0 || totalWeight <= 0) {
    const zeros = new Map<string, number>();
    for (const row of weights) zeros.set(row.id, 0);
    return zeros;
  }
  if (amount <= totalWeight) return splitProportionallyMinor(amount, weights);

  const split = new Map<string, number>();
  for (const row of weights) split.set(row.id, Math.max(0, row.weight));
  for (const [id, extra] of splitProportionallyMinor(amount - totalWeight, weights)) {
    split.set(id, (split.get(id) ?? 0) + extra);
  }
  return split;
};

/** The allocations a case row or a case event stores, read back as written. */
export const storedAllocations = (
  value: unknown,
  /** Where this row came from, so a row that cannot be read can be found again. */
  context = "a recorded refund allocation",
): DecisionLineAllocation[] => {
  if (value === null || value === undefined) return [];
  // The stored shape is this code's own write, so anything else is a row that
  // cannot be read rather than a row with nothing in it. Skipping it would take
  // less money off a product than the refund actually took, which on a revenue
  // card is indistinguishable from a product that earned it. The throw names the
  // case it came from, because the failure surfaces on a card the seller is
  // looking at and the row has to be findable from there.
  if (!Array.isArray(value)) {
    throw new Error(`${context} is not a list: ${JSON.stringify(value)}`);
  }
  return value.map((row) => {
    const candidate = row as Partial<DecisionLineAllocation> | null;
    const lineId = typeof candidate?.lineId === "string" ? candidate.lineId : "";
    const productId = typeof candidate?.productId === "string" ? candidate.productId : "";
    const amountMinor = Number(candidate?.amountMinor);
    if (!lineId || !productId || !Number.isFinite(amountMinor)) {
      throw new Error(`${context} cannot be read: ${JSON.stringify(row)}`);
    }
    return { lineId, productId, amountMinor: Math.round(amountMinor) };
  });
};

/**
 * What earlier decisions on an order already took off each line.
 *
 * Read from the stored allocations and not recomputed: the split a decision wrote
 * is the record of what that refund was, and recomputing it from today's order
 * would move an old decision every time a total is corrected.
 */
export const takenMinorFromDecisions = (
  decisions: Array<{ caseId?: string; metadata?: unknown }>,
): Map<string, number> => {
  const taken = new Map<string, number>();
  for (const decision of decisions) {
    const lines = (decision.metadata as { lines?: unknown } | null)?.lines;
    const where = decision.caseId
      ? `the refund allocation on case ${decision.caseId}`
      : "a recorded refund allocation";
    for (const allocation of storedAllocations(lines, where)) {
      taken.set(allocation.lineId, (taken.get(allocation.lineId) ?? 0) + allocation.amountMinor);
    }
  }
  return taken;
};

/**
 * Which lines a decision refunded, and the money each one took.
 *
 * A refund belongs to the lines that came back, not to the order. The seller's
 * Revenue Earned card is per product, and an order-level amount can only be
 * spread over every line, which is how a product whose line was fully refunded
 * kept showing revenue (row 804). So a refunding decision names its lines: a
 * partial refund must name at least one, and a full refund names them all - the
 * order is coming back whole, so the lines a caller sends with it are ignored
 * rather than trusted to be complete.
 *
 * Each named line gives back at most what the buyer paid for it, less anything an
 * earlier decision on the same order already took from it. That cap is the whole
 * point: it is what makes a fully refunded line reach zero and stops two
 * decisions on one order from taking the same money twice.
 *
 * A decision that moves no money names no lines. `no_refund` and `replacement`
 * are decisions about the order, and recording lines for them would tell a later
 * reader that money went back for a product it never did.
 */
export const allocateDecisionLines = (input: {
  outcome: string;
  refunds: boolean;
  amountMinor: number;
  lineIds?: string[] | null;
  lines: DecisionLine[];
  orderTotalMinor: number;
  /** Minor units earlier decisions on this order already took off each line. */
  takenMinor?: Map<string, number>;
}): DecisionLinesCheck => {
  if (!input.refunds) return { ok: true, allocations: [] };

  const paid = linePaidMinor(input.lines, input.orderTotalMinor);
  const taken = input.takenMinor ?? new Map<string, number>();
  const remaining = (lineId: string): number =>
    Math.max(0, (paid.get(lineId) ?? 0) - (taken.get(lineId) ?? 0));

  const named =
    input.outcome === "full_refund"
      ? input.lines.map((line) => line.id)
      : [...new Set((input.lineIds ?? []).map((lineId) => String(lineId)))];
  if (named.length === 0) return { ok: false, reason: "lines_required", capMinor: 0 };

  const known = new Set(input.lines.map((line) => line.id));
  if (named.some((lineId) => !known.has(lineId))) {
    return { ok: false, reason: "unknown_line", capMinor: 0 };
  }

  // The order's own line order, so the split does not depend on the order the
  // caller happened to list the ids in.
  const namedLines = input.lines.filter((line) => named.includes(line.id));
  const weights = namedLines.map((line) => ({ id: line.id, weight: remaining(line.id) }));
  const capMinor = weights.reduce((sum, row) => sum + row.weight, 0);
  if (input.amountMinor > capMinor) {
    return { ok: false, reason: "amount_above_lines", capMinor };
  }

  const split = splitByWeightMinor(input.amountMinor, weights);
  return {
    ok: true,
    allocations: namedLines.map((line) => ({
      lineId: line.id,
      productId: line.productId,
      amountMinor: split.get(line.id) ?? 0,
    })),
  };
};

// ---------------------------------------------------------------------------
// What a case's status and its outcome mean to a reader deciding about money.
//
// One reading, in the module that owns the statuses and the table below. Three readers ask it:
// the cancel path (order-cancel-decision.ts, whether a decided case still refuses a cancel), the
// drain that closes a session's orders unattended (refund-obligations.ts), and the reopen path
// that gives a cleared loss its refund back (refund-obligation-reopen.ts). Each of them used to
// spell a pair for itself, and the pairs came apart: the drain asked `status === "decided"` while
// the cancel path asked both decided statuses (row 726).
// ---------------------------------------------------------------------------

/** The two statuses that mean a case is still holding its order. */
export const HOLDING_CASE_STATUSES = ["open", "awaiting_seller"] as const;

/**
 * The two statuses that mean a case has reached a decision.
 *
 * `closed` is a decided status: the table below lets a decided case move to it, and CASE_STATUSES
 * carries it. Nothing in this tree writes it - the table, CASE_STATUSES and read queries are the
 * only places it appears, and `canTransition` is never called with it - so a row in it could only
 * come from outside this code. It is read as decided anyway: a reader deciding whether to send
 * money cannot treat a status it recognises as "no decision yet".
 */
export const DECIDED_CASE_STATUSES = ["decided", "closed"] as const;

export type CaseStanding = {
  /** Still being worked: it may yet decide, so no unattended close may take its order. */
  holding: boolean;
  /** A decision has been reached, under either decided status. */
  decided: boolean;
  /** The decision kept the money (`no_refund`, `replacement`). False unless `decided`. */
  keepsMoney: boolean;
  /** Nothing here can say what this row is doing: an unknown status, or an unreadable outcome. */
  unclassified: boolean;
  /** Whether the case stands between its order and an unattended close. */
  owns: boolean;
};

/**
 * What one case row means, asked once so the three money readers cannot disagree.
 *
 * A case owns its order while it is in flight, and after a decision only when that decision kept
 * the money: `no_refund` kept the sale's money and `replacement` owes goods, so a close that
 * ignored either would queue the refund the decision refused. A case that decided to refund does
 * not own its order - the refund is the thing that has to go out - and neither does one that
 * closed with no decision recorded, because nobody is holding that order.
 *
 * A row nobody has classified owns it too: a status outside both pairs, or a decided row whose
 * outcome is not one of DECISION_OUTCOMES. For a reader deciding whether to send money the safe
 * error is the one that leaves the row where it is, not the one that pays a buyer against a
 * decision nobody read. The callers say `unclassified` out loud rather than settling such a row
 * as though they knew (the drain answers `unrecognised_status` and names it for a person).
 *
 * What is reachable in production: a decided case with `full_refund` or `partial_refund` - that
 * case no longer holds the order, so the order's own refund is what settles it. The
 * closed-without-decision shape is a trap rather than a state this code makes; it reads as not
 * owning because that is what a closed case with no decision means if one ever appears.
 */
export const caseStanding = (row: {
  status?: string | null;
  decisionOutcome?: string | null;
}): CaseStanding => {
  const status = String(row.status ?? "");
  const outcome = String(row.decisionOutcome ?? "");
  const holding = (HOLDING_CASE_STATUSES as readonly string[]).includes(status);
  const decided = (DECIDED_CASE_STATUSES as readonly string[]).includes(status);
  const keepsMoney = decided && (PROTECTED_OUTCOMES as readonly string[]).includes(outcome);
  // An empty outcome is a decision that recorded none, which the callers treat as "no decision
  // kept the money". A non-empty outcome outside DECISION_OUTCOMES is a row written by something
  // that did not use validateDecision, and nothing can say what it means.
  const unreadableOutcome =
    decided && outcome !== "" && !(DECISION_OUTCOMES as readonly string[]).includes(outcome);
  const unclassified = (!holding && !decided) || unreadableOutcome;
  return { holding, decided, keepsMoney, unclassified, owns: holding || keepsMoney || unclassified };
};

const TRANSITIONS: Record<CaseStatus, CaseStatus[]> = {
  // A fresh case waits for an admin. Asking the seller starts their clock, and
  // asking again from awaiting_seller is allowed: it resets the due date, which
  // is what an admin chasing a silent seller does.
  open: ["awaiting_seller", "decided"],
  // The seller answering is what awaiting_seller was waiting for, and it puts the
  // case back in front of a person: "open" is the status the sweep never decides
  // and an admin does. Asking again from here is still allowed, because a seller
  // can answer twice and an admin can still chase.
  awaiting_seller: ["awaiting_seller", "open", "decided"],
  // Reopening is an admin action on new facts, and it goes back to open.
  decided: ["closed", "open"],
  closed: ["open"],
};

/** The status changes that exist. Anything else is a bug, not a transition. */
export const canTransition = (from: string, to: string): boolean =>
  (TRANSITIONS[from as CaseStatus] ?? []).includes(to as CaseStatus);

/**
 * The idempotency key a decision's refund is issued under.
 *
 * Per decision, not per case: a reopened case is a second decision about the same
 * order, and it has to be able to refund again. `generation` is the reopen time in
 * milliseconds, 0 for the first decision, so a retry of one decision keeps its key
 * (the provider replays instead of refunding twice) while the decision after a
 * reopen gets a key of its own.
 */
export const caseRefundKey = (caseId: string, generation = 0): string =>
  generation > 0 ? `case-refund-${caseId}-${generation}` : `case-refund-${caseId}`;

/** The generation a case is on: the reopen time, or 0 for the first decision. */
export const caseGeneration = (reopenedAt?: Date | string | null): number => {
  if (!reopenedAt) return 0;
  const at = reopenedAt instanceof Date ? reopenedAt.getTime() : new Date(reopenedAt).getTime();
  return Number.isFinite(at) && at > 0 ? at : 0;
};

/** When a silent seller's case is decided for the buyer. */
export const adminRequestDueAt = (requestedAt: Date): Date =>
  new Date(requestedAt.getTime() + ADMIN_REQUEST_HOURS * HOUR);

/**
 * The event id a decision's own refund is written under, in the ledger and in the order log.
 *
 * One spelling because it is now asked for in three places that must agree: the reversal the
 * decision writes inside its own transaction, the discriminator of the `refund_settled` event
 * that says the money came back, and the quiet sync that runs after the commit (and, on the
 * recovery path, after the money is recorded a second time). A second spelling of the same id is
 * how one movement gets two names, and the ledger's index cannot see across writers to catch it.
 *
 * The generation is the decision's, not the case's: a reopened case decides again, and its refund
 * has to be able to write its own reversal. At generation 0 the suffix is dropped, which is the
 * shape the ids already in production carry - see the note on the hand-settled family below for
 * why that one does the opposite. The claim key (`claimKey`, above) happens to spell the
 * generation-0 form too, and they do not collide because they live in different stores: one is a
 * Redis claim, the other a ledger and log id.
 */
export const caseDecisionRefundEventId = (caseId: string, generation: number): string =>
  generation > 0 ? `case-decision:${caseId}:${generation}` : `case-decision:${caseId}`;

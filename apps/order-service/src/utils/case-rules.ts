// The rules a case follows, as pure functions: when the buyer may open one, what
// a decision is allowed to say, and which status changes exist. Kept out of the
// routes so each rule can be tested as a table instead of through a database, and
// so the sweep that decides a silent seller uses the same functions the admin
// route does.

import { unset } from "@packages/libs/mongo/unset";

/** A product with no return window on record is a 14-day window, never "none". */
export const RETURN_WINDOW_DEFAULT_DAYS = 14;

/** The seller's answer window. Past this, the buyer may open a case. */
export const CASE_UNLOCK_HOURS = 48;

/** How long after the estimated delivery date a case may still be opened. */
export const CASE_WINDOW_DAYS = 30;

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

// The names that keep an outstanding obligation's refund from being returned.
// A decision that finds fraud, or records that the buyer already has the goods,
// keeps it through the reason it gives; a replacement keeps it by its outcome
// alone, because the buyer receives goods for the money and paying them back as
// well would pay them twice.
//
// A closed set on purpose. reasonCode is free text (case_events.reasonCode), and
// matching strings in it would be a rule that stops working the day someone
// writes "Fraud" or "goods received" instead of "fraud". A new way of keeping the
// money gets in by joining this list, so whoever adds a decision outcome has to
// look at it.
export const KEEPS_THE_MONEY_REASONS = ["fraud", "goods_received", "replacement"] as const;
export type KeepsTheMoneyReason = (typeof KEEPS_THE_MONEY_REASONS)[number];

export const keepsTheMoney = (outcome: string, reasonCode?: string | null): boolean => {
  const names: readonly string[] = KEEPS_THE_MONEY_REASONS;
  // An outcome that keeps the money by itself, whatever reason it names.
  if (names.includes(outcome)) return true;
  return outcome === "no_refund" && !!reasonCode && names.includes(reasonCode);
};

// open            the case exists and no admin has asked the seller for anything
// awaiting_seller the admin asked, and the seller's 48 hours are running
// decided         a decision is recorded; the money has been dealt with or is owed
// closed          filed away, and the only way back is an admin reopen
export const CASE_STATUSES = ["open", "awaiting_seller", "decided", "closed"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * The return window for a product. The column's default only applies to rows
 * written after it existed, so every product that predates it is null, and null
 * has to mean the default: a missing number is not a refusal to accept returns.
 */
export const returnWindowDaysOf = (
  product?: { returnWindowDays?: number | null } | null,
): number => {
  const days = product?.returnWindowDays;
  return typeof days === "number" && Number.isFinite(days) && days > 0
    ? days
    : RETURN_WINDOW_DEFAULT_DAYS;
};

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
  | "order_cancelled"
  | "order_refunded"
  | "case_already_open"
  | "funds_frozen"
  | "no_estimate"
  | "in_transit";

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
 * Whether a case may open now. Every refusal names its reason, because the buyer
 * is shown why: a dead button with no sentence is the thing this replaces.
 */
export const caseEligibility = (input: {
  order?: {
    status?: string | null;
    refundStatus?: string | null;
    fundsFrozenAt?: Date | null;
    estimatedDeliveryAt?: Date | null;
    deliveryStatus?: string | null;
  } | null;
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
  now: Date;
}): Eligibility => {
  const { order, helpRequest, now } = input;
  if (!helpRequest) return { allowed: false, reason: "no_help_request" };
  if (order?.status === "Cancelled") return { allowed: false, reason: "order_cancelled" };
  if (order?.refundStatus) return { allowed: false, reason: "order_refunded" };
  if (helpRequest.caseOpenedAt) return { allowed: false, reason: "case_already_open" };
  if (input.openCase) return { allowed: false, reason: "case_already_open" };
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

  // The 30 days run from the estimated delivery date. Without one there is
  // nothing to count from, so the window is open rather than silently expired.
  if (order?.estimatedDeliveryAt) {
    const closes = order.estimatedDeliveryAt.getTime() + CASE_WINDOW_DAYS * DAY;
    if (now.getTime() > closes) return { allowed: false, reason: "past_window" };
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

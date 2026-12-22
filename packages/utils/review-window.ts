// How long a buyer has to leave or change a review, and which clock starts it.
//
// The decision, 2026-12-13: 100 days from delivery. The sentence this product copied came from
// Etsy, which gives 100 days from the earlier of the carrier's delivery record or the maximum
// estimated delivery and lets a buyer edit inside it; eBay gives 60 days from delivery or the
// expected delivery, whichever comes first, and 90 from purchase when no expected date exists;
// AliExpress gives 30 days after the order completes; Amazon's 90 days is seller feedback rather
// than a product review. 100 is the most generous of the four and it sits inside our own windows:
// a case can be opened up to 30 days after the estimated delivery (CASE_WINDOW_DAYS) and never
// more than 180 days after the order (REFUND_LIMIT_DAYS), so a case that resolves in the buyer's
// favour still leaves time to review, and a review cannot reopen the money question afterwards.
//
// Nothing is retroactive: the landing database held no reviews at all when this was written
// (productReviews 0, shopReviws 0, reviewReports 0), so the window starts with the next review
// written and there is nothing to migrate.
//
// One constant, one function, three write paths and the page: the number is written down here so
// the gate and the sentence a buyer reads cannot drift apart.
export const REVIEW_WINDOW_DAYS = 100;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Which record the window was measured from.
 *
 * `delivery_log` is the order's own event log, the same record the fold reads for
 * `DerivedOrderState.wasDelivered`, and it is preferred because it is the fact rather than a
 * column a writer may never have stamped: two thirds of the delivered orders in the landing
 * database carry no `deliveredAt` at all.
 */
export type ReviewClock = "delivery_log" | "deliveredAt" | "deliveryConfirmedAt";

export type ReviewWindow = Readonly<{
  /** Which record the window was measured from, or null when nothing dates the delivery. */
  clock: ReviewClock | null;
  /** The last instant a review may be written or changed. Null when nothing dates it. */
  closesAt: Date | null;
  /** Whether a write is allowed now. True when nothing dates the delivery, and that is on purpose. */
  open: boolean;
  /** Nothing dates this delivery: the window could not be measured, so it was not applied. */
  unknownClock: boolean;
}>;

export type ReviewWindowInput = {
  /** The instant of the order's own `delivered` event, read from its log. */
  loggedDeliveredAt?: Date | string | null;
  /** The `orders.deliveredAt` column, written when a delivery is recorded. */
  deliveredAt?: Date | string | null;
  /** The buyer's own confirmation, the last source with a date on it. */
  deliveryConfirmedAt?: Date | string | null;
};

const instantOf = (value: unknown): Date | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * The instant of the order's last `delivered` event, from the rows the fold reads.
 *
 * The same event `deriveOrderState` folds into `wasDelivered`; this returns the `at` it carries,
 * which the state itself does not expose. An event with no readable `at` answers null rather than
 * a guessed time.
 */
export const loggedDeliveryInstantOf = (
  events: ReadonlyArray<{ seq?: number | null; kind?: string | null; at?: Date | string | null }> | null | undefined,
): Date | null => {
  if (!events || events.length === 0) return null;
  const delivered = [...events]
    .filter((event) => String(event?.kind ?? "") === "delivered")
    .sort((a, b) => Number(a?.seq ?? 0) - Number(b?.seq ?? 0));
  const last = delivered[delivered.length - 1];
  return last ? instantOf(last.at) : null;
};

/**
 * The window an order gives a review.
 *
 * The `deliveredAt` column first, then the order's own log, then the buyer's confirmation. A row
 * that none of them dates FAILS OPEN: `open` is true and `unknownClock` says why. A missing clock
 * is a record gap on our side, and a buyer looking at an order the page shows as delivered should
 * not be told they may not review it because nothing wrote a date. Two thirds of the delivered
 * orders in the landing database are in that state, so it is the normal case rather than an edge,
 * and the count is what decides whether the gap needs a backfill - not this function.
 */
export const reviewWindowFor = (
  input: ReviewWindowInput | null | undefined,
  now: Date = new Date(),
): ReviewWindow => {
  const delivered = instantOf(input?.deliveredAt);
  const logged = instantOf(input?.loggedDeliveredAt);
  const confirmed = instantOf(input?.deliveryConfirmedAt);
  // The column first, the log second, the buyer's confirmation last: the column is the delivery
  // record every reader of this order already uses, the log is the same fact written as an event,
  // and a confirmation happens after the delivery, so measuring from it would hand out a window
  // longer than the rule says.
  const clock: ReviewClock | null = delivered
    ? "deliveredAt"
    : logged
      ? "delivery_log"
      : confirmed
        ? "deliveryConfirmedAt"
        : null;
  const start = delivered ?? logged ?? confirmed;
  if (!start || !clock) {
    return { clock: null, closesAt: null, open: true, unknownClock: true };
  }
  const closesAt = new Date(start.getTime() + REVIEW_WINDOW_DAYS * DAY_MS);
  return {
    clock,
    closesAt,
    open: now.getTime() <= closesAt.getTime(),
    unknownClock: false,
  };
};

/**
 * The day a window closes, as a sentence can print it.
 *
 * UTC on purpose: the server's own timezone is not the buyer's, and a date that shifts by a day
 * depending on where the process runs is a date two people can disagree about. The page formats
 * the same instant in the reader's own zone.
 */
export const reviewWindowDay = (closesAt: Date): string =>
  closesAt.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

/**
 * The refusal a buyer reads when they have no delivered order of this product at all - which is not a
 * closed window, and not an unreadable one: there is nothing to review yet. The page shows it where the
 * review control would be and the server refuses with it, so the two cannot come to say different
 * things about the same state.
 */
export const reviewNeedsADeliveredOrder =
  "You can review a product once its order has been delivered.";

/** The refusal a buyer reads when the window on a review they have not written yet has closed. */
export const reviewWindowClosedForNewReview = (closesAt: Date | null): string =>
  closesAt
    ? `A review of this order can be written until ${reviewWindowDay(closesAt)}. That window has closed, so a new review cannot be written here.`
    : "A review of this order can no longer be written here.";

/** The refusal a buyer reads when the window on the review they already wrote has closed. */
export const reviewWindowClosedForChange = (closesAt: Date | null): string =>
  closesAt
    ? `A review of this order can be changed until ${reviewWindowDay(closesAt)}. That window has closed, so this review can no longer be changed or deleted.`
    : "This review can no longer be changed or deleted.";

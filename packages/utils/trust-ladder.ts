/**
 * The trust ladder: how long a seller's money waits before it can be withdrawn.
 *
 * Zeyad's decision, 1 January: the clock starts at the SALE rather than at the delivery, a new
 * seller waits fourteen days, and a seller with a clean record waits two. Cash on delivery is
 * untouched - it dates from the remittance, which is when the platform actually has the money.
 *
 * ONE CONDITION THAT IS NOT ETSY'S. Nothing releases before the order is delivered. The clock runs
 * from the sale, but if the parcel has not arrived the money waits for the delivery as well:
 * `releaseAtFor` answers the LATER of (sale + the seller's wait) and (delivery + the buffer). Etsy
 * can pay a seller before the buyer receives because it funds buyer protection itself; this
 * platform cannot, and a seller paid for a parcel that never arrived is the failure it cannot
 * absorb. The buffer is the time the buyer needs to have the parcel in hand and look at it.
 *
 * TWO RUNGS, THREE CRITERIA. "Established with a clean record" is not a judgement: it is a
 * delivered-order count, a case rate over a window, and an account age, each with a number below.
 * A seller who does not meet all three waits on the new rung - there is no third, punitive rung,
 * because failing to qualify for the fast one is the same lever without a third state to explain.
 *
 * THE NUMBERS ARE STARTING VALUES, CHOSEN FROM ARITHMETIC RATHER THAN MEASURED. Bingo starts on a
 * clean database, so there is no marketplace to fit them to; every one of them is settable on the
 * admin dashboard, which is the answer to a threshold that turns out to be wrong.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The wait for a seller who has not earned the fast rung, counted from the sale. */
export const TRUST_NEW_SELLER_WAIT_DAYS = 14;

/** The wait for a seller with a clean record, counted from the sale. */
export const TRUST_ESTABLISHED_WAIT_DAYS = 2;

/**
 * How long after the delivery the money waits at the earliest, on either rung.
 *
 * Three days: the parcel is in the buyer's hands and there is a day to look at it, it is shorter
 * than the seven-day delivery hold this replaces so the fast rung is genuinely faster, and it does
 * not pretend to be buyer protection - the case window still runs and an open case still freezes
 * the money.
 */
export const TRUST_RELEASE_BUFFER_DAYS = 3;

/**
 * The starting thresholds for the fast rung, and why each number.
 *
 * - `minDeliveredOrders: 20` - at twenty, one case in the window is already five per cent of the
 *   record, so a three per cent ceiling means a case-free window until a shop passes about
 *   thirty-four delivered orders. Twenty is roughly a month of trading for a small shop; below it
 *   the record is noise and one unhappy buyer is the whole signal.
 * - `maxCaseRateBps: 300` - at most three per cent of delivered orders opened a case in the window.
 *   A rate rather than a count, so volume is not punished, and in basis points so the comparison
 *   never runs through a float.
 * - `minAccountAgeDays: 90` - one quarter, so the delivered count cannot be manufactured in a week
 *   of self-dealt orders.
 */
export const TRUST_LADDER_DEFAULTS = {
  minDeliveredOrders: 20,
  maxCaseRateBps: 300,
  minAccountAgeDays: 90,
} as const;

/** The window the case rate is measured over. Ninety days: a case can be opened up to thirty days
 * after the estimated delivery plus the product's return window, and a shorter window would score a
 * case against orders it never saw. */
export const TRUST_CASE_WINDOW_DAYS = 90;

/** Bounds the admin screen refuses outside of, so a typo cannot put every seller on a year's hold. */
export const TRUST_LADDER_BOUNDS = {
  minDeliveredOrders: { min: 0, max: 1000 },
  maxCaseRateBps: { min: 0, max: 10_000 },
  minAccountAgeDays: { min: 0, max: 3650 },
  releaseBufferDays: { min: 0, max: 90 },
  // The per-seller hold an admin can set on `sellers.releaseDelayDays`. A year is the ceiling: past
  // that the money is not being held, it is being kept, and that is a decision about a person's
  // livelihood that this field should not be able to make.
  overrideDelayDays: { min: 0, max: 365 },
} as const;

export type TrustThresholds = {
  minDeliveredOrders: number;
  maxCaseRateBps: number;
  minAccountAgeDays: number;
  releaseBufferDays: number;
};

/**
 * What the ladder is decided on: three facts about the seller, read at the delivery.
 *
 * `deliveredOrders` is the shop's whole record, because the fast rung asks what the shop has done;
 * `deliveredInWindow` is the denominator the case rate is computed over, because a rate that divides
 * this quarter's cases by five years of orders reports a shop as cleaner than it is. The two are
 * different questions and are kept apart rather than folded into one count.
 */
export type TrustFacts = {
  deliveredOrders: number;
  deliveredInWindow: number;
  casesInWindow: number;
  caseRateBps: number;
  accountAgeDays: number;
};

export type TrustRung = "new" | "established";

export const isTrustThreshold = (
  field: keyof typeof TRUST_LADDER_BOUNDS,
  value: unknown,
): value is number => {
  const bounds = TRUST_LADDER_BOUNDS[field];
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= bounds.min &&
    value <= bounds.max
  );
};

/**
 * The thresholds in force, from the stored row with the defaults for anything unreadable.
 *
 * An unreadable stored value answers the default rather than closing the door on every seller: this
 * is a duration, not a switch, and the default is the slower rung. The admin screen names the value
 * it could not read, so a typo is visible where it was made.
 */
export const trustThresholdsOf = (stored: {
  minDeliveredOrders?: unknown;
  maxCaseRateBps?: unknown;
  minAccountAgeDays?: unknown;
  releaseBufferDays?: unknown;
} | null | undefined): TrustThresholds => ({
  minDeliveredOrders: isTrustThreshold("minDeliveredOrders", stored?.minDeliveredOrders)
    ? (stored!.minDeliveredOrders as number)
    : TRUST_LADDER_DEFAULTS.minDeliveredOrders,
  maxCaseRateBps: isTrustThreshold("maxCaseRateBps", stored?.maxCaseRateBps)
    ? (stored!.maxCaseRateBps as number)
    : TRUST_LADDER_DEFAULTS.maxCaseRateBps,
  minAccountAgeDays: isTrustThreshold("minAccountAgeDays", stored?.minAccountAgeDays)
    ? (stored!.minAccountAgeDays as number)
    : TRUST_LADDER_DEFAULTS.minAccountAgeDays,
  releaseBufferDays: isTrustThreshold("releaseBufferDays", stored?.releaseBufferDays)
    ? (stored!.releaseBufferDays as number)
    : TRUST_RELEASE_BUFFER_DAYS,
});

/**
 * The case rate in basis points: cases opened in the window over the orders DELIVERED in that window.
 *
 * The denominator is the window's count and not the shop's whole record, and the parameter says so in
 * its name because the two numbers are the same in every fixture with a young history - which is how
 * the fold from one to the other stayed green through a whole review. Over the whole record a shop
 * with one case this quarter and four hundred deliveries reads twenty-five basis points; over the
 * window it reads five thousand, and only the second is a statement about how it is trading.
 *
 * No orders delivered in the window is a rate of zero, and the count criterion refuses the rung on its
 * own - so a shop too new to have a denominator is not scored by a rate over nothing.
 */
export const caseRateBpsOf = (deliveredInWindow: number, casesInWindow: number): number => {
  if (!Number.isFinite(deliveredInWindow) || deliveredInWindow <= 0) return 0;
  const cases = Number.isFinite(casesInWindow) ? Math.max(0, casesInWindow) : 0;
  return Math.round((cases / deliveredInWindow) * 10_000);
};

/**
 * Which rung the facts earn, and the sentence a screen can print for it.
 *
 * All three criteria have to hold. The sentence names the one that failed first, in the order a
 * seller would check them, so an operator reading it can say what would move this seller up.
 */
export const trustRungOf = (
  facts: TrustFacts,
  thresholds: TrustThresholds,
): { rung: TrustRung; reason: string } => {
  if (facts.accountAgeDays < thresholds.minAccountAgeDays) {
    return {
      rung: "new",
      reason: `the account is ${facts.accountAgeDays} day(s) old and the fast rung needs ${thresholds.minAccountAgeDays}`,
    };
  }
  if (facts.deliveredOrders < thresholds.minDeliveredOrders) {
    return {
      rung: "new",
      reason: `${facts.deliveredOrders} delivered order(s) and the fast rung needs ${thresholds.minDeliveredOrders}`,
    };
  }
  if (facts.caseRateBps > thresholds.maxCaseRateBps) {
    return {
      rung: "new",
      reason: `${(facts.caseRateBps / 100).toFixed(2)}% of delivered orders opened a case and the fast rung allows ${(thresholds.maxCaseRateBps / 100).toFixed(2)}%`,
    };
  }
  return {
    rung: "established",
    reason: `${facts.deliveredOrders} delivered order(s), ${(facts.caseRateBps / 100).toFixed(2)}% of them with a case, ${facts.accountAgeDays} day(s) old`,
  };
};

/** The wait a rung carries, counted from the sale. */
export const waitDaysOfRung = (rung: TrustRung): number =>
  rung === "established" ? TRUST_ESTABLISHED_WAIT_DAYS : TRUST_NEW_SELLER_WAIT_DAYS;

/**
 * What is still missing before this shop reaches the fast rung, in the seller's own words.
 *
 * One sentence per criterion that is not met, so a seller can see all of it rather than the first
 * thing an operator would check. Empty for a shop that is already on the fast rung: there is nothing
 * to fix, and a list of met criteria beside "you are on the fast rung" reads as a warning.
 *
 * These are computed where the rung is decided and sent with the wait, so the screen prints what the
 * server measured instead of re-deriving thresholds in a browser.
 */
export const shortfallOf = (facts: TrustFacts, thresholds: TrustThresholds): string[] => {
  const missing: string[] = [];
  if (facts.deliveredOrders < thresholds.minDeliveredOrders) {
    const short = thresholds.minDeliveredOrders - facts.deliveredOrders;
    missing.push(
      short === 1 ? "1 more delivered order" : `${short} more delivered orders`,
    );
  }
  if (facts.caseRateBps > thresholds.maxCaseRateBps) {
    missing.push(
      `your case rate is ${(facts.caseRateBps / 100).toFixed(2)}% and the ceiling is ${(thresholds.maxCaseRateBps / 100).toFixed(2)}%`,
    );
  }
  if (facts.accountAgeDays < thresholds.minAccountAgeDays) {
    const short = thresholds.minAccountAgeDays - facts.accountAgeDays;
    missing.push(
      short === 1 ? "1 more day of trading" : `${short} more days of trading`,
    );
  }
  return missing;
};

/**
 * The volume below which a shop's public record is not published at all.
 *
 * Ten delivered orders. Below that the rate is not a rate: one unhappy buyer in three prints 33%,
 * and two orders with one case print 50%, which punishes a shop for being new rather than describing
 * it. At ten, a single case reads as one buyer in ten, the denominator is large enough for the figure
 * to move in steps a buyer can interpret, and it sits below the fast rung's twenty so a shop still on
 * the slower rung has a line to show.
 *
 * Below the floor NOTHING is published - not the count and not the rate - so no screen can print a
 * percentage over two orders by accident, and a shop that has not traded yet is silent rather than
 * scored.
 */
export const STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS = 10;

/** What a storefront may say about a shop's record, decided here rather than in a page. */
export type StorefrontTrust = {
  /** Whether the line renders at all. False below the floor. */
  publish: boolean;
  /** The floor in force, so a page can explain the silence instead of guessing at it. */
  floorDeliveredOrders: number;
  /** Delivered orders in the window, or null when the line does not publish. */
  deliveredOrders: number | null;
  /** The share of them that closed without a case, in basis points, or null. */
  resolvedWithoutCaseBps: number | null;
  /** The window the two figures are measured over, in days. */
  windowDays: number;
};

/**
 * The buyer-facing line: how many orders this shop delivered in the window, and how many of them
 * closed without a case.
 *
 * Both figures are over the same window and the same population, so the rate cannot describe a
 * different set of orders from the count beside it. Nothing is published below the floor.
 */
export const storefrontTrustOf = (facts: TrustFacts): StorefrontTrust => {
  const delivered = facts.deliveredInWindow;
  const cases = Math.min(Math.max(0, facts.casesInWindow), delivered);
  if (!Number.isFinite(delivered) || delivered < STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS) {
    return {
      publish: false,
      floorDeliveredOrders: STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS,
      deliveredOrders: null,
      resolvedWithoutCaseBps: null,
      windowDays: TRUST_CASE_WINDOW_DAYS,
    };
  }
  return {
    publish: true,
    floorDeliveredOrders: STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS,
    deliveredOrders: delivered,
    // Basis points, the same unit the ladder compares in, so the number is rounded once and never
    // passes through a float a screen could print as 66.66666667.
    resolvedWithoutCaseBps: Math.round(((delivered - cases) / delivered) * 10_000),
    windowDays: TRUST_CASE_WINDOW_DAYS,
  };
};

const toDate = (value: Date | string | null | undefined): Date | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** How far past the shipment a seller may declare delivery and still have the money wait on it. */
export const TRUST_DECLARED_DATE_CAP_DAYS = 14;

/**
 * When an order's money can be withdrawn, from the date the seller declared at shipment.
 *
 * Two clocks. Clock one runs from the sale and belongs to the seller: ship within the window or
 * the buyer can cancel and be refunded. Clock two runs from the date the seller declares when they
 * ship, and belongs to the buyer: the money moves that many days after the declared date, so a
 * seller who declares a date has given the buyer a deadline to object to.
 *
 * The sale is no longer the fallback anchor. It used to be, and the change is deliberate: a clock
 * that starts on the sale runs whether or not the seller ever promised the buyer anything, so the
 * buyer's money moved on a date nobody told them. Where no date was declared the order does not
 * auto-confirm at all - it has no clock two - and it falls into clock one's failure instead. That
 * is a hole and it stays one: the ship route requires a declaration, so a row without one is an
 * exception path that reaches a person, never a date this function invents.
 *
 * The buyer's confirmation is the strongest anchor there is - they said the parcel arrived - so it
 * is the one arm that keeps the delivered-plus-buffer floor. It does not need the floor: nothing
 * can release before a buyer has confirmed receipt. The floor is kept because a confirmation can
 * be a misclick, and the buffer is the window to undo it.
 *
 * The declared date is capped at fourteen days from shipment, enforced again here for a row that
 * already carries a longer one (the ship route refuses the longer date outright, so a seller's
 * screen cannot save a promise the money clock will not honour). Without the cap a seller could
 * declare a date two months out and keep the buyer's money for two months on a promise nobody
 * would call a promise.
 *
 * Null when there is no anchor: no confirmation and no declared date, or a declared date that is
 * not a date. Guessing "now" would release money on the strength of a status somebody typed, and
 * guessing the sale would restore the clock this replaced. The caller decides what a null means;
 * this answers the date.
 */
export const releaseAtFor = (input: {
  deliveredAt: Date | string | null | undefined;
  /** The buyer's own confirmation, when they made one. The anchor when present. */
  confirmedAt?: Date | string | null | undefined;
  /** The date the seller declared at shipment, frozen into deliveryDeclaredAt. Clock two. */
  declaredAt?: Date | string | null | undefined;
  /** When the order shipped: the start of clock two's cap. */
  shippedAt?: Date | string | null | undefined;
  bufferDays: number;
}): Date | null => {
  const confirmed = toDate(input.confirmedAt);
  const delivered = toDate(input.deliveredAt);
  const declared = toDate(input.declaredAt);
  const shipped = toDate(input.shippedAt);
  // A buffer that is not a number takes the platform's, and a negative one is held at zero: this is
  // the one function that decides when money moves, so a negative buffer must not move it earlier.
  const buffer = Math.max(
    0,
    Number.isFinite(input.bufferDays) ? input.bufferDays : TRUST_RELEASE_BUFFER_DAYS,
  );

  if (confirmed) {
    // The confirmation keeps the delivery-plus-buffer floor, and a confirmation with no delivery date
    // is an inconsistent row rather than a dated one: the delivery step writes both timestamps
    // together and the reversal clears both together, so a row carrying one without the other is a
    // data fault. It answers null and reaches a person through the repair pass - releasing at the
    // moment of the tap, with no window to undo a misclick, is the failure the floor exists against.
    if (!delivered) return null;
    return new Date(Math.max(confirmed.getTime(), delivered.getTime() + buffer * DAY_MS));
  }
  if (!declared) return null;
  const capped = shipped
    ? Math.min(declared.getTime(), shipped.getTime() + TRUST_DECLARED_DATE_CAP_DAYS * DAY_MS)
    : declared.getTime();
  return new Date(capped + buffer * DAY_MS);
};

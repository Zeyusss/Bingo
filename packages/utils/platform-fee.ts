// The platform's cut of a card payment: one rate, one rounding rule, one place.
//
// The rate used to exist four times: the service that charges it, two screens
// that display a seller's fee, and a column header that spelled out "10%". The
// service was the only one that could be right, so changing the rate would have
// left sellers and admins looking at a fee the platform did not take - a number
// about money, shown to the person whose money it is.
//
// The rate itself is now a stored setting the admin dashboard writes, so this
// file no longer owns it: it takes the rate as an argument and the caller reads
// it from the setting. What stays here is the arithmetic, because two callers
// rounding the same total two different ways is the defect this file exists to
// prevent. PLATFORM_FEE_RATE is the default a database with no setting charges.
//
// The rounding: Stripe is charged in minor units, so the fee is floored there.
// Floored in major units instead, a 0.005 EGP fee would be a piastre the intent
// never charged.
export const PLATFORM_FEE_RATE = 0.1;

// The band an admin may set. Zero is legitimate - a waived commission - and the
// ceiling is a guard against a slip of the decimal point: 10 typed where 0.10 was
// meant is a 1000% fee on every order, and a limit refuses it at the write rather
// than discovering it on the first charge.
export const PLATFORM_FEE_RATE_MIN = 0;
export const PLATFORM_FEE_RATE_MAX = 0.5;

/** Whether a value is a rate this platform will charge. */
export const isPlatformFeeRate = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= PLATFORM_FEE_RATE_MIN &&
  value <= PLATFORM_FEE_RATE_MAX;

/** The fee in minor units (piastres) for an order total in major units (EGP). */
export const platformFeeMinorUnits = (totalMajor: number, rate: number): number =>
  Math.floor(Math.round(totalMajor * 100) * rate);

/** The fee in major units (EGP), for display. */
export const platformFee = (totalMajor: number, rate: number): number =>
  platformFeeMinorUnits(totalMajor, rate) / 100;

/**
 * The platform's fee, split across the orders of one checkout.
 *
 * A fee is charged once per intent and an order is one shop's part of a cart, so the
 * whole fee cannot be written onto every row: two shops of 1,000 each with 200 taken
 * reported 200 of fee on both and 400 against 200 charged. Each order records its own
 * share, weighted on what it was worth before its own coupon, because that is what the
 * fee was taken from; weighted on what the buyer paid, the shop that carried a code
 * would be charged less than its own value took.
 *
 * The last row takes whatever rounding left, so the shares sum to exactly the fee.
 *
 * This lives here rather than in the checkout that first wrote it because a repair
 * that recomputes a fee has to split it the same way the charge did: two splitters
 * would be two answers to one question about money, and the row the repair wrote
 * would not match the row the live path writes.
 */
export const splitSessionFee = (
  rows: Array<{ id: string; total?: number | null; discountAmount?: number | null }>,
  feeMinor: number,
  preCouponTotal: number,
): Array<{ id: string; feeMinor: number }> => {
  if (rows.length === 0) return [];
  const sessionMinor = Math.round(preCouponTotal * 100);
  const rowMinor = rows.map((row) =>
    Math.max(0, Math.round((Number(row.total ?? 0) + Number(row.discountAmount ?? 0)) * 100)),
  );
  const rowMinorSum = rowMinor.reduce((sum, value) => sum + value, 0);
  const denominator = sessionMinor > 0 ? sessionMinor : rowMinorSum;

  const shares: Array<{ id: string; feeMinor: number }> = [];
  let cumulative = 0;
  let assigned = 0;
  rows.forEach((row, index) => {
    cumulative += rowMinor[index];
    const upTo = denominator > 0 ? Math.floor((feeMinor * cumulative) / denominator) : 0;
    shares.push({ id: row.id, feeMinor: Math.max(0, upTo - assigned) });
    assigned = upTo;
  });
  const last = shares[shares.length - 1];
  last.feeMinor = Math.max(0, last.feeMinor + (feeMinor - assigned));
  return shares;
};

/**
 * What a repair should write for one intent's orders, worked out from the intent itself.
 *
 * The intent is the authority for the fee, in the same order of precedence the checkout
 * uses when it records one: an application fee Stripe actually takes wins, then the
 * metadata stamped at mint time, and only then nothing - a fee that was never on the
 * intent is a fee no repair can invent, and the caller is told to leave that session
 * alone rather than guess.
 *
 * `fundsHeldBy` comes from the same read for the same reason: a destination charge paid
 * the seller at capture, so the platform never held that money and the wallet must not
 * count it.
 */
export type FeeRepairIntent = {
  application_fee_amount?: number | null;
  metadata?: Record<string, unknown> | null;
  transfer_data?: { destination?: string | null } | null;
};

export type FeeRepairPlan =
  | {
      ok: true;
      feeMinor: number;
      source: "application_fee_amount" | "metadata";
      fundsHeldBy: "platform" | "seller";
      shares: Array<{ id: string; feeMinor: number }>;
    }
  | { ok: false; reason: "no_fee_on_intent" };

export const planFeeRepair = (
  intent: FeeRepairIntent,
  rows: Array<{ id: string; total?: number | null; discountAmount?: number | null }>,
  preCouponTotal: number,
): FeeRepairPlan => {
  // Present is not the same as positive. A zero fee is a rate an admin can set, and Stripe
  // reports application_fee_amount 0 for an intent whose fee really was zero, so a repair
  // that reads "zero" as "missing" leaves a waived order unknown forever. Only an absent
  // (or non-numeric) field means the intent carries no fee at all.
  const minted =
    typeof intent.application_fee_amount === "number" && Number.isFinite(intent.application_fee_amount)
      ? intent.application_fee_amount
      : null;
  const rawStamped = intent.metadata?.platformFeeMinor;
  const stamped = rawStamped === undefined || rawStamped === null ? NaN : Number(rawStamped);
  const fromMetadata = Number.isFinite(stamped) ? stamped : null;
  const feeMinor = minted ?? fromMetadata;
  if (feeMinor === null) return { ok: false, reason: "no_fee_on_intent" };
  return {
    ok: true,
    feeMinor,
    source: minted !== null ? "application_fee_amount" : "metadata",
    fundsHeldBy: intent.transfer_data?.destination ? "seller" : "platform",
    shares: splitSessionFee(rows, feeMinor, preCouponTotal),
  };
};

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

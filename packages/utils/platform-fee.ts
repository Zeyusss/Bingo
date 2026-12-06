// The platform's cut of a card payment, in one place.
//
// The rate used to exist four times: the service that charges it, two screens
// that display a seller's fee, and a column header that spelled out "10%". The
// service was the only one that could be right, so changing the rate would have
// left sellers and admins looking at a fee the platform did not take - a number
// about money, shown to the person whose money it is.
//
// Both sides now call this, and the rounding is the same on both: Stripe is
// charged in minor units, so the fee is floored there. Floored in major units
// instead, a 0.005 EGP fee would be a piastre the intent never charged.
export const PLATFORM_FEE_RATE = 0.1;

/** The fee in minor units (piastres) for an order total in major units (EGP). */
export const platformFeeMinorUnits = (totalMajor: number): number =>
  Math.floor(Math.round(totalMajor * 100) * PLATFORM_FEE_RATE);

/** The fee in major units (EGP), for display. */
export const platformFee = (totalMajor: number): number =>
  platformFeeMinorUnits(totalMajor) / 100;

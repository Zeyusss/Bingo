// The commission a settled order was charged, restated when the rate moved.
//
// `orders.platformFeeMinor` is a fact about what the platform took when the intent was minted:
// it is the fee Stripe was told to take, the fee the seller's earning was computed against, and
// the figure every statement and report reads. A rate change does not make it false, so nothing
// here overwrites it. What the rate change makes is a second fact - what this order should have
// paid under the rate now in force - and the difference between the two is its own movement in
// the ledger, under a key that names the rate it was computed at.
//
// The target is computed the way the charge was, and that is the whole reason this file takes
// the session's orders rather than the one: the fee is charged once per intent and split across
// the session's orders by pre-coupon weight, the last row taking whatever rounding left
// (`splitSessionFee`), and the charge caps the whole fee at what the buyer was actually charged so
// a deep coupon cannot record a commission larger than the money it came from. All three are
// reproduced here. Recomputing one order on its own would disagree with the mint by up to a
// piastre per order at an UNCHANGED rate, and a sync that runs on every transition would then
// write a correction nobody made. Reproducing the split makes "same rate, no movement" true by
// construction rather than by a tolerance.
import { isPlatformFeeRate, platformFeeMinorUnits, splitSessionFee } from "./platform-fee";

/** One order of the payment the restated order belongs to. */
export type FeeRestatementSibling = {
  id: string;
  total?: number | null;
  discountAmount?: number | null;
  /** The delivery fee copied onto that order, in minor units. Part of what the buyer was charged. */
  shippingFeeMinor?: number | null;
};

/**
 * The rate as the version this file keys on: basis points, so 0.1 is `1000bp`.
 *
 * A rate outside the band an admin may set is not a version of anything - it is a number that
 * came from somewhere other than the setting - and it is refused rather than keyed, because a
 * movement keyed under it would be a correction to a fee that no rate on this platform implies.
 */
export const feeRateVersionOf = (rate: number): string => {
  if (!isPlatformFeeRate(rate)) {
    throw new Error(`fee restatement: ${JSON.stringify(rate)} is not a platform fee rate`);
  }
  return `${Math.round(rate * 10000)}bp`;
};

/**
 * The movement's key: one correction per order per rate.
 *
 * The rate is in the key and not the amount, so a replay of the same settlement is absorbed by
 * the index, and a second rate change is a second movement rather than a duplicate of the first.
 * The order is in the key because a payment's correction is one movement per order it carries -
 * the split is what decides each order's share, and one order's share is not another's.
 */
export const feeRestatementKeyOf = (orderId: string, rate: number): string =>
  `order:${orderId}:fee_restated:${feeRateVersionOf(rate)}`;

export type FeeRestatementPlan =
  | {
      ok: true;
      key: string;
      /** What this order's share of the fee is at the rate in force. */
      targetMinor: number;
      /** The payment's whole fee at that rate, after the cap. */
      sessionFeeMinor: number;
      /** Target less what was recorded and what has already been restated. Zero is a no-op. */
      deltaMinor: number;
    }
  | { ok: false; reason: "share-unknown"; detail: string };

/**
 * What this order's fee should be at `rate`, and how far that is from where it stands.
 *
 * `recordedFeeMinor` is what the mint wrote - never overwritten, so it is read as it stands.
 * `movedMinor` is how much the fee has ALREADY been restated by, signed the way a debit is: a
 * correction that raised the fee counts positive, one that lowered it negative. A second rate
 * change then measures from the first correction and not from the mint again, so the movements
 * together land the order on the current rate's figure instead of adding up to more than the rate
 * change was worth.
 */
export const planFeeRestatement = (args: {
  orderId: string;
  rate: number;
  siblings: FeeRestatementSibling[];
  recordedFeeMinor: number;
  movedMinor: number;
}): FeeRestatementPlan => {
  const { orderId, rate, siblings, recordedFeeMinor, movedMinor } = args;
  const key = feeRestatementKeyOf(orderId, rate);
  if (siblings.length === 0) {
    return {
      ok: false,
      reason: "share-unknown",
      detail: "the order's payment carries no orders, so the split the charge used cannot be reproduced",
    };
  }
  // A sibling that cannot say what it was worth before its coupon makes the whole split
  // unreadable, not just its own share: the denominator is what every share is measured against,
  // and a share computed from a partial session is a figure that would move the seller's money by
  // an amount no rate change explains.
  for (const row of siblings) {
    const total = Number(row.total);
    const discount = Number(row.discountAmount ?? 0);
    if (
      row.total === null ||
      row.total === undefined ||
      !Number.isFinite(total) ||
      !Number.isFinite(discount)
    ) {
      return {
        ok: false,
        reason: "share-unknown",
        detail: `order ${row.id} of the same payment carries no total, so the split the charge used cannot be reproduced`,
      };
    }
  }
  const preCouponMajor = siblings.reduce(
    (sum, row) => sum + Number(row.total ?? 0) + Number(row.discountAmount ?? 0),
    0,
  );
  // THE CAP, and it is the charge's own: `payment.ts` prices the fee on the pre-coupon goods and
  // then refuses to let it exceed what the buyer was charged, because a code deep enough puts ten
  // percent of the pre-coupon value above the whole charge - a 950 code on a 1,000 order, which
  // the checkout's floor allows. Without it the restatement's target is the uncapped figure while
  // the recorded fee is the capped one, so an UNCHANGED rate produces a debit for the difference
  // and the seller is charged commission on money nobody paid. The charge's figure is the buyer's
  // total in minor units: the goods after their coupon, plus the delivery fee copied onto each
  // order, rounded once at the sum the way `Math.round(expectedTotal * 100)` rounds it.
  const customerAmountMinor = Math.round(
    siblings.reduce(
      (sum, row) => sum + Number(row.total ?? 0) + Number(row.shippingFeeMinor ?? 0) / 100,
      0,
    ) * 100,
  );
  const sessionFeeMinor = Math.min(
    platformFeeMinorUnits(preCouponMajor, rate),
    customerAmountMinor,
  );
  const shares = splitSessionFee(siblings, sessionFeeMinor, preCouponMajor);
  const mine = shares.find((share) => share.id === orderId);
  if (!mine) {
    return {
      ok: false,
      reason: "share-unknown",
      detail: `the split of the payment's fee at ${feeRateVersionOf(rate)} has no share for order ${orderId}`,
    };
  }
  return {
    ok: true,
    key,
    targetMinor: mine.feeMinor,
    sessionFeeMinor,
    deltaMinor: mine.feeMinor - recordedFeeMinor - movedMinor,
  };
};

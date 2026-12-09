import { formatEgp } from "@/utils/format-currency";

/**
 * Row 1355: the sentence after "Discount:" on the admin order screen.
 *
 * An order records the code STRING and the amount that came off, and nothing about
 * what the code was worth. The screen used to read the code's terms live and print
 * them beside that amount, which is wrong in two ways: a deleted code left nothing to
 * read ("undefined EGP off"), and a code deleted and created again under the same
 * string (the string is unique) made every old order print the new terms beside an
 * amount worked out at the old ones.
 *
 * The order does not hold the terms, so no sentence here can state them for certain.
 * A live code made before the order is the one case where its terms are the order's
 * and they are shown as they always were. In the other two the sentence says plainly
 * that the terms are not shown. It does not work a percentage back out of the amount:
 * a derived figure would be a second wrong number with the first one's authority.
 */
export type OrderCouponTerms = {
  public_name?: string;
  discountType?: string;
  discountValue?: number;
  createdAt?: string | null;
} | null;

/**
 * The line in two parts, so the screen can colour them differently: the amount, and the
 * parenthetical. `caveat` is true when the parenthetical says the terms are NOT shown,
 * which must not wear the colour of a good discount.
 */
export const orderDiscountParts = (
  discountAmount: number,
  coupon: OrderCouponTerms | undefined,
  codeUsed: string | null | undefined,
  orderCreatedAt: string | null | undefined,
): { amount: string; note: string; caveat: boolean } => {
  const amount = `-${formatEgp(discountAmount)}`;
  const code = codeUsed ? `code ${codeUsed}` : "the coupon";

  if (!coupon || coupon.discountValue === undefined || coupon.discountValue === null) {
    return { amount, note: `${code} no longer exists, so its terms are not shown`, caveat: true };
  }

  const made = coupon.createdAt ? new Date(coupon.createdAt).getTime() : NaN;
  const placed = orderCreatedAt ? new Date(orderCreatedAt).getTime() : NaN;
  if (!Number.isNaN(made) && !Number.isNaN(placed) && made > placed) {
    // What the database did, in plain words, and what the screen therefore does: it
    // shows no terms for this order, because the row it could read is not the one the
    // order used.
    return {
      amount,
      note: `${code} was deleted and re-made after this order, so its terms are not shown`,
      caveat: true,
    };
  }

  return {
    amount,
    note: `${coupon.discountType === "percentage" ? `${coupon.discountValue}%` : `${coupon.discountValue} EGP`} off`,
    caveat: false,
  };
};

export const orderDiscountLine = (
  discountAmount: number,
  coupon: OrderCouponTerms | undefined,
  codeUsed: string | null | undefined,
  orderCreatedAt: string | null | undefined,
): string => {
  const { amount, note } = orderDiscountParts(discountAmount, coupon, codeUsed, orderCreatedAt);
  return `${amount} (${note})`;
};

/** What "Coupon Used:" prints, or null when it should not print at all. */
export const orderCouponUsedLabel = (
  coupon: OrderCouponTerms | undefined,
  codeUsed: string | null | undefined,
  orderCreatedAt: string | null | undefined,
): string | null => {
  const made = coupon?.createdAt ? new Date(coupon.createdAt).getTime() : NaN;
  const placed = orderCreatedAt ? new Date(orderCreatedAt).getTime() : NaN;
  const recreated = !Number.isNaN(made) && !Number.isNaN(placed) && made > placed;
  // A live code made before the order: its name, as it always printed. Anything else:
  // the code string the order itself holds, never the name of a row that is not the
  // one the order used.
  if (coupon && !recreated) return coupon.public_name ?? codeUsed ?? null;
  return codeUsed ?? null;
};

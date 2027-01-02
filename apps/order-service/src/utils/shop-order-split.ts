// The cart, split into the orders a checkout will place, before any of them is written.
//
// The coupon is spent once across the cart: each shop's order takes what is left of it, capped at
// that shop's own eligible lines, so the orders' discounts add up to exactly what the session total
// subtracted. That split used to happen inside the transaction that writes the rows, which was fine
// while the row itself was the only reader.
//
// Delivery is priced per order now - a percentage of what that shop sells, a per-item figure on the
// units it ships - so the session's delivery total needs the same split before the session is
// written. Two copies of this arithmetic is how a session and the orders it creates come to disagree
// by a piaster, so it is computed once here and read by both.
import { sumLineAmounts, toPiastres } from "./money";

export type PricedCartLine = {
  id: string;
  quantity: number;
  sale_price: number;
  shopId: string;
  selectedOptions?: unknown;
  personalizationData?: unknown;
  variantKey?: string | null;
};

export type ShopOrderPlan<T extends PricedCartLine = PricedCartLine> = {
  shopId: string;
  items: T[];
  /** What this shop sells before the coupon, in pounds, rounded the way the order total is. */
  goodsBeforeCoupon: number;
  /** The coupon's share stamped on this shop's order, in pounds. */
  discount: number;
  /** What the buyer pays this shop for goods: before the coupon less its share, in pounds. */
  goodsAfterCoupon: number;
  /** The same figure in piastres - what a percentage delivery rate is a share of. */
  goodsAfterCouponMinor: number;
  /** Units in this order, which a per-item delivery rate is charged on. */
  itemCount: number;
};

/**
 * Split a resolved cart into one plan per shop, in the order the orders will be numbered.
 *
 * The shop list is sorted rather than left in the map's insertion order: the split decides how much
 * of the coupon sits on each shop's order, and that is what a per-shop refund or a per-order delivery
 * fee is computed from. Object key order is the cart's insertion order, which nobody could answer a
 * seller's question from.
 */
export const planShopOrders = <T extends PricedCartLine>(input: {
  cart: T[];
  coupon?: { discountedProductIds?: string[]; discountAmount?: number } | null;
}): ShopOrderPlan<T>[] => {
  const byShop = new Map<string, T[]>();
  for (const line of input.cart) {
    const bucket = byShop.get(line.shopId);
    if (bucket) bucket.push(line);
    else byShop.set(line.shopId, [line]);
  }
  const discountedIds = new Set(input.coupon?.discountedProductIds ?? []);
  let couponDiscountLeft = Number(input.coupon?.discountAmount ?? 0);
  const plans: ShopOrderPlan<T>[] = [];
  for (const shopId of [...byShop.keys()].sort()) {
    const items = byShop.get(shopId) as T[];
    const goodsBeforeCoupon = toPiastres(sumLineAmounts(items));
    const discountedHere = toPiastres(
      sumLineAmounts(items.filter((item) => discountedIds.has(item.id))),
    );
    // A coupon is stamped only on the order it actually discounted: copied onto every shop's order,
    // the confirmation email added the discount up once per shop and printed a subtotal higher than
    // the cart ever was. The code discounts every eligible line in its own shop; other shops pay full
    // price, and the rest of the coupon goes to the next shop in the cart.
    const discount =
      discountedHere > 0 ? toPiastres(Math.min(couponDiscountLeft, discountedHere)) : 0;
    couponDiscountLeft = toPiastres(couponDiscountLeft - discount);
    const goodsAfterCoupon = toPiastres(Math.max(0, goodsBeforeCoupon - discount));
    plans.push({
      shopId,
      items,
      goodsBeforeCoupon,
      discount,
      goodsAfterCoupon,
      goodsAfterCouponMinor: Math.round(goodsAfterCoupon * 100),
      itemCount: items.reduce(
        (count, item) => count + Math.max(0, Math.round(Number(item.quantity) || 0)),
        0,
      ),
    });
  }
  return plans;
};

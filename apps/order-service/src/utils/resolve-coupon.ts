import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import type { ResolvedCartLine } from "./resolve-cart-pricing";

export interface ValidatedCoupon {
  code: string;
  discount: number;
  discountAmount: number;
  discountType: string;
  discountedProductId: string;
  /** Percentage value when discountType is "percentage"; otherwise 0 */
  discountPercent: number;
}

/**
 * Validate coupon against DB + resolved cart (DB prices).
 * Codes with an expiresAt in the past are refused. Older codes have no expiresAt and never expire.
 */
export async function resolveCouponFromDb(
  couponCode: string,
  resolvedCart: ResolvedCartLine[],
  userId?: string,
): Promise<ValidatedCoupon> {
  // The code is plain text from the request body. An object, array or huge
  // string is never a real coupon, so refuse it before it reaches the query.
  if (typeof couponCode !== "string") {
    throw new ValidationError("Coupon code isn't valid!");
  }
  const code = couponCode.trim();
  if (!code) {
    throw new ValidationError("Coupon code is required.");
  }
  if (code.length > 100) {
    throw new ValidationError("Coupon code isn't valid!");
  }

  const discount = await prisma.discount_codes.findUnique({
    where: { discountCode: code },
  });

  if (!discount) {
    throw new ValidationError("Coupon code isn't valid!");
  }

  if (discount.expiresAt && discount.expiresAt.getTime() <= Date.now()) {
    throw new ValidationError("This coupon has expired.");
  }

  // Usage limits: without them a one-time code can be reused forever.
  if (discount.maxUses != null && discount.usedCount >= discount.maxUses) {
    throw new ValidationError("This coupon has been fully used.");
  }
  if (discount.perUserLimit != null && userId) {
    const mine = await prisma.coupon_redemptions.count({
      where: { couponId: discount.id, userId },
    });
    if (mine >= discount.perUserLimit) {
      throw new ValidationError("You have already used this coupon.");
    }
  }

  const shopIds = [...new Set(resolvedCart.map((item) => item.shopId))];
  const shops = await prisma.shops.findMany({
    where: { id: { in: shopIds } },
    select: { id: true, sellerId: true },
  });
  const sellerIdByShopId = new Map(shops.map((s) => [s.id, s.sellerId]));

  const matchingProduct = resolvedCart.find(
    (item) =>
      item.discount_codes.includes(discount.id) &&
      sellerIdByShopId.get(item.shopId) === discount.sellerId,
  );

  if (!matchingProduct) {
    throw new ValidationError(
      "No eligible product in cart for this coupon, or coupon does not belong to this shop.",
    );
  }

  const lineTotal = matchingProduct.sale_price * matchingProduct.quantity;
  let discountAmount = 0;

  if (discount.discountType === "percentage") {
    discountAmount = (lineTotal * discount.discountValue) / 100;
  } else if (discount.discountType === "flat") {
    discountAmount = discount.discountValue;
  } else {
    throw new ValidationError("Invalid coupon type.");
  }

  discountAmount = Math.min(discountAmount, lineTotal);

  return {
    code: discount.discountCode,
    discount: discount.discountValue,
    discountAmount: Math.round(discountAmount * 100) / 100,
    discountType: discount.discountType,
    discountedProductId: matchingProduct.id,
    discountPercent:
      discount.discountType === "percentage" ? discount.discountValue : 0,
  };
}

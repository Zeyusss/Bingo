import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import type { ResolvedCartLine } from "./resolve-cart-pricing";
import { sumLineAmounts, toPiastres } from "./money";

export interface ValidatedCoupon {
  code: string;
  discount: number;
  discountAmount: number;
  discountType: string;
  /** The first eligible line, kept for clients that echo a single id back. */
  discountedProductId: string;
  /** Every line the code discounts, sorted by id so the order never depends on the cart. */
  discountedProductIds: string[];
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
  if (discount.perUserLimit != null) {
    // A per-user limit cannot be checked without knowing the user, and passing
    // when there is no id is a limit that silently stops existing for whichever
    // caller forgot one. Every caller passes a user today; this refuses rather
    // than trusting that to stay true.
    if (!userId) {
      throw new ValidationError("Sign in to use this coupon.");
    }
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

  // Every eligible line, not just the first one the cart happened to list. The
  // client controls cart order, so picking one line made the same cart and code
  // worth 200 one way and 20 the other.
  const matchingLines = resolvedCart
    .filter(
      (item) =>
        item.discount_codes.includes(discount.id) &&
        sellerIdByShopId.get(item.shopId) === discount.sellerId,
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  if (matchingLines.length === 0) {
    throw new ValidationError(
      "No eligible product in cart for this coupon, or coupon does not belong to this shop.",
    );
  }

  // The raw sum of the eligible lines, unrounded: the cap and the percentage are
  // taken on it and the result is rounded once on the way out.
  const lineTotal = sumLineAmounts(matchingLines);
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
    discountAmount: toPiastres(discountAmount),
    discountType: discount.discountType,
    discountedProductId: matchingLines[0].id,
    discountedProductIds: matchingLines.map((item) => item.id),
    discountPercent:
      discount.discountType === "percentage" ? discount.discountValue : 0,
  };
}

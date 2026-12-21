import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import type { ResolvedCartLine } from "./resolve-cart-pricing";
import { sumLineAmounts, toPiastres } from "./money";
import {
  countHeldCouponClaims,
  countHeldCouponUses,
  couponLimitRefusal,
  perUserCouponRefusal,
  sweepExpiredCouponClaimsForBuyer,
  sweepExpiredCouponClaimsForCoupon,
} from "./coupon-claim";

/** What the coupon's row said when it was applied. Written onto the order as `couponSnapshot`. */
export interface CouponTermsSnapshot {
  couponId: string;
  code: string;
  publicName: string;
  discountType: string;
  discountValue: number;
  maxUses: number | null;
  expiresAt: string | null;
}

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
  /** The row as it stood at this moment, for the order to keep. */
  terms: CouponTermsSnapshot;
}

/**
 * Validate coupon against DB + resolved cart (DB prices).
 * Codes with an expiresAt in the past are refused. Older codes have no expiresAt and never expire.
 */
export async function resolveCouponFromDb(
  couponCode: string,
  resolvedCart: ResolvedCartLine[],
  userId?: string,
  options?: { ownSessions?: string[] },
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

  // A retired row is not a code any more, and this is the one place every by-text
  // reader of the column goes through - the cart (resolve-cart-pricing.ts:376), the
  // payment step (payment.ts:914) and the checkout (checkout.ts:343).
  //
  // A row the seller cannot see and the cap does not count cannot price. That is the
  // rule, and it is why the guard belongs here and not on the five other by-text reads:
  // the display read is what the kept text is for, the completion attribution needs a
  // retired row to resolve, and the payment step's own read runs only after this
  // function has validated the code, so it is covered transitively. The delete
  // route keeps the row when orders still name it, which is what makes a retired row
  // reachable at checkout at all; without this guard that row still priced a new cart,
  // while the seller's list hid it and the eight-code cap stopped counting it - the
  // shop reading one code lighter while the code still worked.
  //
  // Not the not-found sentence (row 2136). "Coupon code isn't valid!" is true of a code
  // that never existed and false of one the seller withdrew: the first is the buyer's
  // typing, the second is not their mistake at all, and telling them they got it wrong
  // points them at re-typing rather than at asking the shop. This sentence says what is
  // true on both readings - the code is not one they can use now - and says nothing about
  // who retired it, so it cannot read as an accusation.
  if (discount.deactivatedAt != null) {
    throw new ValidationError("This coupon code is no longer available.");
  }

  if (discount.expiresAt && discount.expiresAt.getTime() <= Date.now()) {
    throw new ValidationError("This coupon has expired.");
  }

  // Usage limits: without them a one-time code can be reused forever.
  //
  // usedCount is every redemption of the code. The uses a checkout in progress
  // is holding are not in it yet, so they are added here from the same count the
  // checkout's own admission check takes: a code the checkout would refuse is not
  // offered to the buyer first.
  if (discount.maxUses != null) {
    let held = await countHeldCouponClaims({
      prisma,
      couponId: discount.id,
      ownSessions: options?.ownSessions,
    });
    if (
      couponLimitRefusal({
        usedCount: discount.usedCount,
        heldForCode: held,
        maxUses: discount.maxUses,
      }) === "cap"
    ) {
      // An expired claim row is a use nobody holds, and it keeps counting until
      // something deletes it. The sweep that deletes it is a cron job, so a
      // stalled job would call this code finished while a checkout with it would
      // still go through. Ask again after handing back what has expired, and
      // only then refuse.
      // The root client, before any transaction of the caller's: state it.
      const swept = await sweepExpiredCouponClaimsForCoupon({
        prisma,
        couponId: discount.id,
      });
      if (swept > 0) {
        held = await countHeldCouponClaims({
          prisma,
          couponId: discount.id,
          ownSessions: options?.ownSessions,
        });
      }
      if (
        couponLimitRefusal({
          usedCount: discount.usedCount,
          heldForCode: held,
          maxUses: discount.maxUses,
        }) === "cap"
      ) {
        throw new ValidationError("This coupon has been fully used.");
      }
    }
  }
  if (discount.perUserLimit != null) {
    // A per-user limit cannot be checked without knowing the user, and passing
    // when there is no id is a limit that silently stops existing for whichever
    // caller forgot one. Every caller passes a user today; this refuses rather
    // than trusting that to stay true.
    if (!userId) {
      throw new ValidationError("Sign in to use this coupon.");
    }
    // The uses the buyer holds, not only the ones they have paid for: a claim
    // taken by another checkout of theirs is a use, and it is what the allowance
    // document counted when it was seeded. ownSessions is the buyer's own
    // checkout, whose claim is the use they are asking about.
    let mine = await countHeldCouponUses({
      prisma,
      couponId: discount.id,
      userId,
      ownSessions: options?.ownSessions,
    });
    if (couponLimitRefusal({ usedByBuyer: mine, perUserLimit: discount.perUserLimit }) === "per-user") {
      // Same at the buyer's end: the row that refuses them may have expired, and
      // the checkout they would place next hands it back before it counts. Do it
      // here too, or the cart refuses a checkout that would succeed.
      // This client is the root one, not a transaction: resolveCouponFromDb is
      // called by the cart, the payment step and the checkout, all of them before
      // any transaction of theirs. Say so, and the sweep opens one per claim.
      const swept = await sweepExpiredCouponClaimsForBuyer({
        prisma,
        couponId: discount.id,
        userId,
      });
      if (swept > 0) {
        mine = await countHeldCouponUses({
          prisma,
          couponId: discount.id,
          userId,
          ownSessions: options?.ownSessions,
        });
      }
    }
    if (couponLimitRefusal({ usedByBuyer: mine, perUserLimit: discount.perUserLimit }) === "per-user") {
      // Which sentence the buyer earns is a question about their redemption
      // rows alone: a claim is a checkout in flight, not a use.
      throw new ValidationError(
        await perUserCouponRefusal({
          prisma,
          couponId: discount.id,
          userId,
          perUserLimit: discount.perUserLimit,
        }),
      );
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
    terms: {
      couponId: discount.id,
      code: discount.discountCode,
      publicName: discount.public_name,
      discountType: discount.discountType,
      discountValue: discount.discountValue,
      maxUses: discount.maxUses ?? null,
      expiresAt: discount.expiresAt ? discount.expiresAt.toISOString() : null,
    },
  };
}

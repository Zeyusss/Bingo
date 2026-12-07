import prisma from "@packages/libs/prisma";

// How long a claim may sit before the next request may take it over. It covers
// the work between claim and release - a count and one create - so it is short
// on purpose, and a request that outlives it loses the claim to the next one
// rather than blocking the seller until someone intervenes.
export const DISCOUNT_CODE_CLAIM_TIMEOUT_MS = 5_000;

/**
 * Take the seller's claim, or report that someone else holds it.
 *
 * Returns the stamp this request owns, which is also what releases it: a claim
 * that was taken over while this request was running belongs to the new owner,
 * and this request must not delete it.
 *
 * The unique index on sellerId is what makes this mutual exclusion rather than a
 * read: two creates for the same shop cannot both insert a claim, so they cannot
 * both count the seller's live codes and both create. A claim left behind by a
 * crash is not an exception to handle by hand - it goes stale after the timeout
 * and the next request takes it over, which is the normal path a crash leaves.
 */
export const takeDiscountCodeClaim = async (
  sellerId: string,
  now: Date = new Date(),
): Promise<Date | null> => {
  try {
    await prisma.discountCodeClaims.create({ data: { sellerId, lockedAt: now } });
    return now;
  } catch (error: any) {
    if (error?.code !== "P2002") throw error;
  }

  const existing = await prisma.discountCodeClaims.findUnique({ where: { sellerId } });
  if (!existing) return null;

  const staleBefore = new Date(now.getTime() - DISCOUNT_CODE_CLAIM_TIMEOUT_MS);
  if (existing.lockedAt.getTime() > staleBefore.getTime()) return null;

  // Compare-and-set on the stamp that was read: if two requests both decide the
  // claim is stale, only the one whose update matches that stamp takes it.
  const taken = await prisma.discountCodeClaims.updateMany({
    where: { sellerId, lockedAt: existing.lockedAt },
    data: { lockedAt: now },
  });
  return taken.count === 1 ? now : null;
};

/** Release the claim, but only if this request still owns it. */
export const releaseDiscountCodeClaim = async (
  sellerId: string,
  lockedAt: Date,
): Promise<void> => {
  await prisma.discountCodeClaims.deleteMany({ where: { sellerId, lockedAt } });
};

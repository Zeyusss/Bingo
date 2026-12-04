import prisma from "@packages/libs/prisma";

/**
 * True when the coupon row has no usedCount at all (or a null one).
 *
 * A row written before usedCount got its default has the field absent. Prisma
 * reads that as 0, but the compare-and-set `where: { usedCount: 0 }` does not
 * match an absent field, so the redemption silently updates 0 rows. That is a
 * data problem (run scripts/backfill-legacy-defaults.mjs), not a usage cap, and
 * it needs to be logged as one. Raw Mongo is used because Prisma cannot filter
 * on an absent required field. A failed lookup answers false so the caller
 * keeps its normal message.
 */
export const couponUsedCountIsAbsent = async (couponId: string): Promise<boolean> => {
  try {
    const res = (await prisma.$runCommandRaw({
      count: "discount_codes",
      query: { _id: { $oid: couponId }, usedCount: null },
    })) as { n?: number };
    return (res?.n ?? 0) > 0;
  } catch {
    return false;
  }
};

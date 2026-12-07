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
export const couponUsedCountIsAbsent = async (
  couponId: string,
  client: RawClient = prisma,
): Promise<boolean> => {
  try {
    const res = (await client.$runCommandRaw({
      count: "discount_codes",
      query: { _id: { $oid: couponId }, usedCount: null },
    })) as { n?: number };
    return (res?.n ?? 0) > 0;
  } catch {
    return false;
  }
};

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };

/**
 * Take the first use of a coupon whose row has no counter yet.
 *
 * The compare-and-set cannot do it. Prisma reads an absent `usedCount` as 0, so
 * `where { usedCount: 0 }` looks like it should match - and it matches nothing,
 * because Prisma 6 does not match `{ field: null }` against a field that was
 * never written (see packages/libs/mongo/unset.ts for the rule). There is also
 * no number to increment, so `{ increment: 1 }` writes nothing.
 *
 * Mongo can do both in one document write, so the filter and the write stay one
 * step: `usedCount: null` matches the absent field, `$set` writes 1, and
 * `nModified` is the count the caller decides on - the same evidence
 * `updateMany`'s `count` gave before. A lost race is still a lost race: if
 * another writer set the field first, the filter does not match and nothing is
 * modified.
 *
 * Pass the transaction client, so the write joins the claim rather than
 * committing beside it.
 */
export const takeFirstCouponUse = async (
  client: RawClient,
  couponId: string,
): Promise<boolean> => {
  const res: any = await client.$runCommandRaw({
    update: "discount_codes",
    updates: [
      {
        q: { _id: { $oid: couponId }, usedCount: null },
        u: { $set: { usedCount: 1 } },
        multi: false,
      },
    ],
  });
  return Number(res?.nModified ?? 0) === 1;
};

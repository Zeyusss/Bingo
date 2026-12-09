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
 * step: `usedCount: null` matches the absent field, `$set` writes the counted
 * redemption rows plus this use (1 for a coupon with no history), and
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
  // The counter this creates is the cap's whole view of the coupon until the hourly
  // reconcile repairs it, so it is seeded from the redemption rows the coupon
  // already has, plus this use. Writing 1 over a history it did not count made a
  // code capped at 500 with 500 rows allow 499 more. This runs only for a row
  // whose counter is absent (the caller checks), so the count is a once-per-broken-
  // coupon read, not a read on the ordinary claim.
  //
  // Counted here and not before the cap: two claims that both saw the absence
  // would both scan and both write the same counted + 1, and one use would vanish.
  // Here the filter below lets exactly one of them write. The one use that remains
  // exposed is this claim's own: the cap ran before the counter existed.
  //
  // An aggregation, not the `count` command: MongoDB refuses `count` inside a
  // multi-document transaction (error 263, OperationNotSupportedInTransaction) every
  // time, on any replica set, and this runs inside the claim's. `aggregate` is
  // allowed there. There is no index on couponId, so on a broken coupon this scans
  // the collection once inside the transaction; that is a once-per-broken-coupon
  // cost on a row state that does not exist in this database.
  const counted: any = await client.$runCommandRaw({
    aggregate: "coupon_redemptions",
    pipeline: [{ $match: { couponId: { $oid: couponId } } }, { $count: "n" }],
    cursor: {},
  });
  const batch = counted?.cursor?.firstBatch;
  // `$count` answers with no document at all when nothing matched: that is zero rows,
  // but only when the server did answer with a cursor.
  const rows = Array.isArray(batch) ? (batch.length === 0 ? 0 : Number(batch[0]?.n)) : NaN;
  if (!Number.isInteger(rows) || rows < 0) {
    // Not counting is not zero rows: writing 1 now is the bug this replaces.
    throw new Error(
      `Could not count the redemption rows of coupon ${couponId}, so its first use was not written`,
    );
  }
  const res: any = await client.$runCommandRaw({
    update: "discount_codes",
    updates: [
      {
        q: { _id: { $oid: couponId }, usedCount: null },
        u: { $set: { usedCount: rows + 1 } },
        multi: false,
      },
    ],
  });
  return Number(res?.nModified ?? 0) === 1;
};

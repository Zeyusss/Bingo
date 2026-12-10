import prisma from "@packages/libs/prisma";
import { couponLimitRefusal } from "./coupon-claim";

/**
 * True when the coupon row has no usedCount at all (or a null one).
 *
 * A row written before usedCount got its default has the field absent. Prisma
 * reads that as 0, but the compare-and-set `where: { usedCount: 0 }` does not
 * match an absent field, so the redemption silently updates 0 rows. That is a
 * data problem (run scripts/backfill-legacy-defaults.mjs), not a usage cap, and
 * it needs to be logged as one. Raw Mongo is used because Prisma cannot filter
 * on an absent required field.
 *
 * Measured against a real replica set, this question used to answer with a lie.
 * The only production caller asks it inside the claim transaction, where the
 * `count` command is refused (error 263), so the command threw on every
 * transaction and the catch below answered false - "the counter is present" -
 * and the completion refused a legitimate buyer with the cap error. Hence the
 * aggregate below, and hence a throw rather than a false answer when the command
 * does not answer at all: an unanswered question is not evidence of a counter.
 */
export const couponUsedCountIsAbsent = async (
  couponId: string,
  client: RawClient = prisma,
): Promise<boolean> => {
  // An aggregation, not the `count` command: MongoDB refuses `count` inside a
  // multi-document transaction (error 263, OperationNotSupportedInTransaction)
  // every time, and `aggregate` is allowed there. The same reasoning and the same
  // shape as the redemption count in takeFirstCouponUse.
  const res: any = await client.$runCommandRaw({
    aggregate: "discount_codes",
    pipeline: [
      { $match: { _id: { $oid: couponId }, usedCount: null } },
      { $count: "n" },
    ],
    cursor: {},
  });
  const batch = res?.cursor?.firstBatch;
  if (!Array.isArray(batch)) {
    // No cursor is not an answer. "The command never ran" and "the counter is
    // present" are different facts, and answering false for the first is what
    // turned a dead session into a refusal that blamed another writer. The caller
    // turns this throw into the data error it is.
    throw new Error(
      `Could not read whether coupon ${couponId} has a usedCount: the aggregate answered without a cursor`,
    );
  }
  // `$count` answers with no document at all when nothing matched.
  return batch.length > 0 && Number(batch[0]?.n) > 0;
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

/**
 * Add one to a coupon's counter with no condition on the value it holds.
 *
 * This is the last write of `takeCouponUseWithoutTheCheck`, and it exists because the
 * alternative - a completion that honours a discount and counts nothing - is money out
 * with no record. `$inc`, not `$set`: a figure computed from a read is stale by the time
 * it lands, and this write is only reached when two writers have already moved the row.
 *
 * It cannot be used on a row that has no counter: `$inc` would create the field at 1, and
 * a code with a history of redemptions would read as one use against a cap it had already
 * spent. `takeFirstCouponUse` is the write for that row, because it counts the redemption
 * rows before it writes; the caller reaches for this one only when the counter is there.
 */
export const takeCouponUseUnguarded = async (
  client: RawClient,
  couponId: string,
): Promise<boolean> => {
  const res: any = await client.$runCommandRaw({
    update: "discount_codes",
    updates: [
      { q: { _id: { $oid: couponId } }, u: { $inc: { usedCount: 1 } }, multi: false },
    ],
  });
  return Number(res?.nModified ?? 0) === 1;
};

type CouponWriteClient = RawClient & {
  discount_codes: {
    findUnique: (args: any) => PromiseLike<any>;
    updateMany: (args: any) => PromiseLike<{ count: number }>;
  };
};

/**
 * What became of a use that had to be counted without the missing-counter check.
 *
 *   counted  the row carries the use, and the caller writes the redemption row that
 *            justifies it.
 *   cap      the row's own count is at the code's cap, so the refusal every other
 *            completion makes is the truthful one and the caller refunds the buyer.
 *   failed   nothing could be written. This is the only outcome that leaves the count
 *            short of the discount that was honoured, and it is the caller's to log.
 */
export type UncheckedCouponUse = "counted" | "cap" | "failed";

/**
 * Take a coupon's use when the question "is this row's counter missing?" could not be
 * answered, and the compare-and-set that followed matched nothing.
 *
 * The completion has already honoured the discount by the time this runs: the order
 * completes with it, the buyer paid the discounted total, and the only open question is
 * whether the use is on the row. So every step here is about counting it, and the one
 * refusal it can make is the cap - the code's own ceiling, which is not this check's
 * question and is answered the same way for every other completion.
 *
 * The two shapes behind a lost compare-and-set are both recoverable, and neither is a cap
 * race:
 *
 *   - the row has no counter, so `where: { usedCount: 0 }` matched nothing. Prisma reads an
 *     absent field as the schema default, which is exactly why the check exists. The
 *     repair that can write this row is `takeFirstCouponUse`, whose filter is
 *     `usedCount: null`.
 *   - another writer moved the count in this instant. The fresh read below is the figure
 *     to guard the next increment on.
 *
 * A third writer can still land between that read and that write. Then the guard is what
 * gives way, not the count: `takeCouponUseUnguarded` adds the use anyway, which can leave
 * the row one above its redemptions - a number a person can see and check - instead of a
 * use that was never written. On a row that has no counter at all, that write would seed
 * 1 over a history it never counted, so there the repair is retried once and a second
 * failure is reported rather than papered over.
 */
export const takeCouponUseWithoutTheCheck = async (
  client: CouponWriteClient,
  couponId: string,
): Promise<UncheckedCouponUse> => {
  // The repair first: it is the only write that can reach a row with no counter, and the
  // check that would have told us the row is one of those is the check that failed. Its
  // own read counts the redemption rows, so it can fail too - and that is not a reason to
  // stop, because the steps below still count the use.
  try {
    if (await takeFirstCouponUse(client, couponId)) return "counted";
  } catch {
    // The count of this coupon's redemptions could not be read. Fall through: the row may
    // still carry a counter, and a guarded increment needs no history to be correct.
  }

  const fresh = await client.discount_codes.findUnique({
    where: { id: couponId },
    select: { usedCount: true, maxUses: true },
  });
  if (!fresh) return "failed";

  // The ceiling, answered from the figure just read and before anything is written. It is
  // the same refusal the top of the claim makes, and it is truthful here: the count really
  // is at the cap.
  if (
    couponLimitRefusal({ usedCount: fresh.usedCount, heldForCode: 0, maxUses: fresh.maxUses }) ===
    "cap"
  ) {
    return "cap";
  }

  const guarded = await client.discount_codes.updateMany({
    where: { id: couponId, usedCount: fresh.usedCount },
    data: { usedCount: { increment: 1 } },
  });
  if (guarded?.count === 1) return "counted";

  if (fresh.usedCount == null) {
    // Still no counter, so the seeding write is the only correct one and it is retried
    // here rather than replaced by an increment of 1.
    try {
      return (await takeFirstCouponUse(client, couponId)) ? "counted" : "failed";
    } catch {
      return "failed";
    }
  }

  return (await takeCouponUseUnguarded(client, couponId)) ? "counted" : "failed";
};

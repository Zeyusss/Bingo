// Keeps discount_codes.usedCount in step with the redemption rows.
//
// The two can drift. The undo of a cancellation has three paths where it cannot
// give a use back to the counter but must still restore the redemption row: the
// coupon row is gone, the code is at its cap, or another use landed first. The
// gap then compounds, because a later cancel decrements from the already-low
// counter and can end up allowing a use on a code that is full.
//
// The per-user limit is not affected: it counts rows, and a row the boot's collapse removes
// is a duplicate of one that stays, so the count of uses is the same before and after. What
// drifts is the global cap. This recounts and corrects it.
//
// Rules this keeps:
// - This job never deletes a redemption row. A row pointing at a coupon that no longer
//   exists is reported and skipped, not counted into anything. The one place that does
//   delete one is the boot that builds the redemption key, and only a row it has already
//   archived (apps/order-service/src/utils/coupon-redemption-index.ts).
// - Only coupons whose stored value differs are written. A row with no usedCount
//   at all reads as 0, so it differs only when it has rows, and it is written by
//   the raw conditional seed below rather than reported and left alone.
// - The figure written is the redemption rows and nothing else. A code's held
//   claims are added when its cap is read (couponLimitRefusal), so counting them
//   into usedCount would charge a use twice once the claim becomes a row and
//   would leave a released claim charged to the code. The run's own summary line
//   says so, because the number is read by people.
// - The stored values are read before the rows are counted, and a write is
//   conditional on the value that was read. A use that lands between the read
//   and the write bumps the counter, the filter misses, and the next run counts
//   it; nothing is overwritten with a count taken before the change.
// - Counting and writing go through Prisma, not raw commands: `groupBy` returns
//   couponId as the string the rest of the code uses, and `updateMany` is the
//   conditional write. A raw aggregate hands back ObjectIds and a cursor, and
//   reading only its first batch would count coupons past it as zero rows and
//   then write that zero.
// - A run that would rewrite too many coupons, or that counts something not
//   believable, stops and says so instead of rewriting the collection.

export type ReconcileLogger = {
  info: (message: string) => void;
  warning: (message: string) => void;
  error: (message: string) => void;
};

export type ReconcileResult = {
  checked: number;
  differing: number;
  /** Coupons this run actually wrote. Always 0 in a dry run. */
  fixed: number;
  /**
   * Coupons a dry run would write, seeds included, so the number a dry run
   * reports is the number the apply run would really set.
   */
  wouldFix: number;
  /**
   * Coupons whose row had no usedCount at all and were given one from their
   * redemption rows by this run. They are in `fixed` too: this is the breakdown.
   */
  seeded: number;
  /**
   * Coupons that needed a write and did not get one. A row with no usedCount is
   * no longer one of these - it is seeded below - so this is the row that moved
   * under the run: another writer set or cleared the counter between the read
   * and the write, and the conditional write missed on purpose.
   */
  unwritable: number;
  danglingRows: number;
  /**
   * Coupons skipped because they count more than MAX_PLAUSIBLE_ROWS redemption
   * rows. They are in `checked` and in none of `differing`, `fixed`, `unwritable`
   * or `stopped`, so without this number a run that skipped them reads exactly
   * like a clean sweep. Left at the stored value, never repaired past the ceiling.
   */
  implausible: number;
  /** Set when the run refused to write. Nothing was changed. */
  stopped?: string;
};

// A run that would rewrite more coupons than this stops: a number that size is
// a symptom (a broken writer, a bad deploy), and a mass rewrite would hide it.
export const MAX_FIXES_PER_RUN = 50;

// More rows than this for one coupon is not believable here. Reported and left
// alone rather than written into usedCount.
export const MAX_PLAUSIBLE_ROWS = 100000;

// The one raw read left, and only on a missed write: Prisma cannot filter on an
// absent field, so this is how coupon-data.ts asks the same question. A failed
// lookup answers false, and the caller logs the ordinary miss.
const counterIsAbsent = async (prisma: any, couponId: string): Promise<boolean> => {
  try {
    const res = await prisma.$runCommandRaw({
      count: 'discount_codes',
      query: { _id: { $oid: couponId }, usedCount: null },
    });
    return Number(res?.n ?? 0) > 0;
  } catch {
    return false;
  }
};

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

/**
 * Give a counter to a coupon row that has none, conditioned on it still having
 * none.
 *
 * Prisma cannot filter on an absent field, so the write that would repair these
 * rows is a raw one - the same command and the same predicate as
 * `counterIsAbsent` above, and the same write `takeFirstCouponUse` makes in the
 * completion path. The filter is what keeps it a compare-and-set: `usedCount:
 * null` matches the row only while it is still absent, so a use that lands first
 * bumps the field, this misses, and the next run counts it from the rows it can
 * see. An unconditional `$set` here would overwrite that use.
 *
 * Answers whether the write landed. A failure answers false and the coupon is
 * reported as unwritable, never as fixed.
 */
const seedAbsentCounter = async (
  prisma: any,
  couponId: string,
  rows: number,
): Promise<boolean> => {
  try {
    const res: any = await prisma.$runCommandRaw({
      update: 'discount_codes',
      updates: [
        {
          q: { _id: { $oid: couponId }, usedCount: null },
          u: { $set: { usedCount: rows } },
          multi: false,
        },
      ],
    });
    return Number(res?.nModified ?? 0) === 1;
  } catch {
    return false;
  }
};

// Says what happened, and in a dry run says what would happen without claiming
// a coupon is fixable when this job cannot write it: an absent usedCount cannot
// be matched by the conditional write, so those are counted apart.
const summaryLine = (result: ReconcileResult, applied: boolean): string =>
  `Coupon usage reconcile: checked ${plural(result.checked, 'coupon', 'coupons')}, ` +
  `${result.differing} differed, ` +
  `${applied ? `${result.fixed} fixed` : `${result.wouldFix} would be fixed`}, ` +
  `${result.seeded > 0 ? `${result.seeded} by seeding a missing usedCount, ` : ''}` +
  // The absence check stops at the ceiling, so on a run that stopped the count
  // is a lower bound: it only examined the coupons it looked at.
  `${result.unwritable > 0 ? `${result.stopped ? 'at least ' : ''}${result.unwritable} could not be written (the row moved while the run worked), ` : ''}` +
  `${result.implausible > 0 ? `${result.implausible} implausible (more than ${MAX_PLAUSIBLE_ROWS} redemption rows, left alone), ` : ''}` +
  `${plural(result.danglingRows, 'dangling row', 'dangling rows')} skipped` +
  `${result.stopped ? `, stopped: ${result.stopped}` : ''}. ` +
  // Why the figure is the row count and not the row count plus held claims,
  // in the run's own output rather than only in a comment above it: a claim is
  // a use a checkout is holding, the cap adds a code's held claims when it
  // reads them (couponLimitRefusal), and a claim can be released or turned into
  // a row at any moment after this write. Counting them into usedCount would
  // therefore both double-count the ones that become rows and leave the ones
  // that are released charged to the code.
  `usedCount counts redemption rows only; a code's held claims are added when its cap is read, so they are not counted here.`;

type Differing = {
  id: string;
  code: string;
  stored: number;
  rows: number;
};

/**
 * Recount every coupon's redemption rows and correct the ones whose stored
 * usedCount disagrees. With `apply: false` it reports and writes nothing.
 * Running it twice in a row changes nothing the second time.
 */
export const reconcileCouponUsage = async ({
  prisma,
  logger,
  apply,
  maxFixes = MAX_FIXES_PER_RUN,
}: {
  prisma: any;
  logger: ReconcileLogger;
  apply: boolean;
  /** Overrides the per-run ceiling. The scheduled job leaves it at the default. */
  maxFixes?: number;
}): Promise<ReconcileResult> => {
  // The stored values first: these are what the writes below are conditioned on,
  // so a use that lands after this read makes the write miss instead of being
  // overwritten with a count taken before it.
  const coupons = await prisma.discount_codes.findMany({
    select: { id: true, discountCode: true, usedCount: true },
  });

  // One grouped count for the whole collection. Prisma returns couponId as the
  // same string the coupon rows carry, and it pages the result itself, so a
  // coupon past the first batch is still counted.
  const grouped = await prisma.coupon_redemptions.groupBy({
    by: ['couponId'],
    _count: { _all: true },
  });
  const rowsByCoupon = new Map<string, number>();
  const unreadable: unknown[] = [];
  for (const group of grouped ?? []) {
    const couponId = group?.couponId;
    if (typeof couponId !== 'string') {
      // A key this code cannot read used to be skipped, which reads as "this
      // coupon has no redemptions" - and usedCount would then be written from a
      // map missing rows the job never saw. Abort: a reconcile that cannot read
      // the rows must neither report nor fix.
      unreadable.push(couponId);
      continue;
    }
    rowsByCoupon.set(couponId, Number(group._count?._all ?? 0));
  }
  if (unreadable.length > 0) {
    const stopped =
      `${unreadable.length} grouped rows carry a couponId this code cannot read ` +
      `(first: ${JSON.stringify(unreadable[0])}); refusing to reconcile rather than ` +
      `count them as no redemptions`;
    logger.error(`Coupon usage reconcile: ${stopped}.`);
    return {
      checked: coupons.length,
      differing: 0,
      fixed: 0,
      wouldFix: 0,
      unwritable: 0,
      danglingRows: 0,
      implausible: 0,
      stopped,
    };
  }
  const known = new Set(coupons.map((coupon: any) => coupon.id));

  // Real history that outlived its coupon: report it, count it into nothing,
  // delete nothing.
  const dangling = [...rowsByCoupon.keys()].filter((couponId) => !known.has(couponId));
  // Rows, not coupons: an operator reading "dangling rows" wants the number of
  // redemption rows pointing at a coupon that is gone, which is the rows each
  // of those ids carries, not how many ids there are.
  const danglingRows = dangling.reduce((sum, couponId) => sum + (rowsByCoupon.get(couponId) ?? 0), 0);
  for (const couponId of dangling) {
    const count = rowsByCoupon.get(couponId) ?? 0;
    logger.warning(
      `Coupon usage reconcile: ${plural(count, 'redemption row points', 'redemption rows point')} at coupon ${couponId}, which no longer exists. Left alone.`,
    );
  }

  const differing: Differing[] = [];
  let implausible = 0;
  for (const coupon of coupons) {
    const rows = rowsByCoupon.get(coupon.id) ?? 0;
    const stored = typeof coupon.usedCount === 'number' ? coupon.usedCount : 0;
    if (rows > MAX_PLAUSIBLE_ROWS) {
      logger.error(
        `Coupon usage reconcile: coupon ${coupon.id} (${coupon.discountCode}) counts ${rows} redemption rows, which is not believable. Left at ${stored}.`,
      );
      implausible += 1;
      continue;
    }
    if (rows !== stored) {
      differing.push({ id: coupon.id, code: coupon.discountCode, stored, rows });
    }
  }

  const result: ReconcileResult = {
    checked: coupons.length,
    differing: differing.length,
    fixed: 0,
    wouldFix: 0,
    seeded: 0,
    unwritable: 0,
    danglingRows,
    implausible,
  };

  // A row with no usedCount cannot be matched by the conditional `updateMany`
  // below - Prisma reads the absent field as 0 and a filter on 0 matches nothing
  // - so those rows used to be counted as unwritable on every run and left to a
  // human running scripts/backfill-legacy-defaults.mjs. They are the rows this
  // job exists for: the completion path seeds one from the row count rather than
  // writing 1 over a history it did not count, and the same write belongs here.
  // Each is still checked with the absence read, and each still costs one round
  // trip, so the ceiling is spent the same way it was before.
  const fixable: (Differing & { absent: boolean })[] = [];
  for (const item of differing) {
    const absent = item.stored === 0 && (await counterIsAbsent(prisma, item.id));
    fixable.push({ ...item, absent });
    // The pre-check stops as soon as the slice is full: a run then costs the
    // ceiling, not the backlog. The coupons it did not examine are left to the
    // next run, which is where they would have gone anyway.
    if (fixable.length >= maxFixes) break;
  }

  // A run rewrites at most `maxFixes` coupons, and a backlog larger than that is
  // worked through a slice at a time rather than refused outright: refusing left
  // the drift exactly where it was on every run, so a backlog past the ceiling
  // was never repaired at all. The count it reports is the total that differs,
  // which is known without checking each one; the slice is what this run writes.
  const toFix = fixable;
  if (differing.length > maxFixes && fixable.length >= maxFixes) {
    result.stopped = `${differing.length} coupons differ in total, more than the ${maxFixes} a run may rewrite; this run rewrites the first ${toFix.length} it can and the rest wait for the next`;
    logger.warning(`Coupon usage reconcile: ${result.stopped}.`);
  }

  if (!apply) {
    for (const item of toFix) {
      result.wouldFix += 1;
      if (item.absent) result.seeded += 1;
      const difference = item.rows - item.stored;
      logger.info(
        item.absent
          ? `Coupon usage reconcile (dry run): coupon ${item.id} (${item.code}) has no usedCount; it would be given the ${item.rows} its redemption rows count.`
          : `Coupon usage reconcile (dry run): coupon ${item.id} (${item.code}) stores ${item.stored}, rows say ${item.rows} (${difference > 0 ? '+' : ''}${difference}).`,
      );
    }
    logger.info(summaryLine(result, false));
    return result;
  }

  for (const item of toFix) {
    if (item.absent) {
      // The raw write, because the conditional `updateMany` below cannot match an
      // absent field. Conditioned on the absence itself, so a use that lands
      // between the read and this write makes the filter miss rather than being
      // overwritten with a count taken before it.
      const seeded = await seedAbsentCounter(prisma, item.id, item.rows);
      if (seeded) {
        result.fixed += 1;
        result.seeded += 1;
        logger.warning(
          `Coupon usage reconcile: coupon ${item.id} (${item.code}) had no usedCount; set it to the ${item.rows} its redemption rows count.`,
        );
      } else {
        result.unwritable += 1;
        logger.error(
          `Coupon usage reconcile: coupon ${item.id} (${item.code}) no longer has the absent usedCount this run was going to seed, or the write did not land; left for the next run.`,
        );
      }
      continue;
    }
    // Conditional on what was read: a redemption that landed while this ran
    // bumps the counter, this misses, and the next run counts it.
    const written = await prisma.discount_codes.updateMany({
      where: { id: item.id, usedCount: item.stored },
      data: { usedCount: item.rows },
    });
    if (Number(written?.count ?? 0) === 1) {
      result.fixed += 1;
      logger.warning(
        `Coupon usage reconcile: coupon ${item.id} (${item.code}) stored usedCount ${item.stored}, rows said ${item.rows}. Set to ${item.rows}.`,
      );
    } else if (item.stored === 0 && (await counterIsAbsent(prisma, item.id))) {
      // The row lost its usedCount between the check above and this write; the
      // next run seeds it.
      result.unwritable += 1;
      logger.error(
        `Coupon usage reconcile: coupon ${item.id} (${item.code}) lost its usedCount while the run was working; left for the next run.`,
      );
    } else {
      result.unwritable += 1;
      logger.warning(
        `Coupon usage reconcile: coupon ${item.id} (${item.code}) changed while the run was working; left for the next run.`,
      );
    }
  }

  logger.info(summaryLine(result, true));
  return result;
};

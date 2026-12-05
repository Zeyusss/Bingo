// Keeps discount_codes.usedCount in step with the redemption rows.
//
// The two can drift. The undo of a cancellation has three paths where it cannot
// give a use back to the counter but must still restore the redemption row: the
// coupon row is gone, the code is at its cap, or another use landed first. The
// gap then compounds, because a later cancel decrements from the already-low
// counter and can end up allowing a use on a code that is full.
//
// The per-user limit is not affected: it counts rows, and the rows are always
// there. What drifts is the global cap. This recounts and corrects it.
//
// Rules this keeps:
// - A redemption row is never deleted. A row pointing at a coupon that no
//   longer exists is reported and skipped, not counted into anything.
// - Only coupons whose stored value differs are written.
// - The stored values are read before the rows are counted, and a write is
//   conditional on the value that was read. A use that lands between the read
//   and the write bumps the counter, the filter misses, and the next run counts
//   it; nothing is overwritten with a count taken before the change.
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
  fixed: number;
  danglingRows: number;
  /** Set when the run refused to write. Nothing was changed. */
  stopped?: string;
};

// A run that would rewrite more coupons than this stops: a number that size is
// a symptom (a broken writer, a bad deploy), and a mass rewrite would hide it.
export const MAX_FIXES_PER_RUN = 50;

// More rows than this for one coupon is not believable here. Reported and left
// alone rather than written into usedCount.
export const MAX_PLAUSIBLE_ROWS = 100000;

const summaryLine = (result: ReconcileResult, applied: boolean): string =>
  `Coupon usage reconcile: checked ${result.checked} coupons, ${result.differing} differed, ` +
  `${result.fixed} ${applied ? 'fixed' : 'would be fixed'}, ` +
  `${result.danglingRows} dangling rows skipped` +
  `${result.stopped ? `, stopped: ${result.stopped}` : ''}.`;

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

  // One aggregation, not a count per coupon. couponId is an ObjectId, and the
  // rest of this file works in the hex strings Prisma hands out, so the group
  // key is stringified here.
  const grouped = await prisma.$runCommandRaw({
    aggregate: 'coupon_redemptions',
    pipeline: [
      { $group: { _id: '$couponId', rows: { $sum: 1 } } },
      { $project: { _id: 0, couponId: { $toString: '$_id' }, rows: 1 } },
    ],
    cursor: { batchSize: MAX_PLAUSIBLE_ROWS },
  });
  const rowsByCoupon = new Map<string, number>();
  for (const doc of grouped?.cursor?.firstBatch ?? []) {
    if (typeof doc?.couponId === 'string') rowsByCoupon.set(doc.couponId, Number(doc.rows ?? 0));
  }
  const known = new Set(coupons.map((coupon: any) => coupon.id));

  // Real history that outlived its coupon: report it, count it into nothing,
  // delete nothing.
  const dangling = [...rowsByCoupon.keys()].filter((couponId) => !known.has(couponId));
  for (const couponId of dangling) {
    logger.warning(
      `Coupon usage reconcile: ${rowsByCoupon.get(couponId)} redemption rows point at coupon ${couponId}, which no longer exists. Left alone.`,
    );
  }

  const differing: Differing[] = [];
  for (const coupon of coupons) {
    const rows = rowsByCoupon.get(coupon.id) ?? 0;
    const stored = typeof coupon.usedCount === 'number' ? coupon.usedCount : 0;
    if (rows > MAX_PLAUSIBLE_ROWS) {
      logger.error(
        `Coupon usage reconcile: coupon ${coupon.id} (${coupon.discountCode}) counts ${rows} redemption rows, which is not believable. Left at ${stored}.`,
      );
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
    danglingRows: dangling.length,
  };

  if (differing.length > maxFixes) {
    result.stopped = `${differing.length} coupons differ, more than the ${maxFixes} a run may rewrite`;
    logger.error(`Coupon usage reconcile stopped: ${result.stopped}. Nothing was written.`);
    return result;
  }

  if (!apply) {
    for (const item of differing) {
      const difference = item.rows - item.stored;
      logger.info(
        `Coupon usage reconcile (dry run): coupon ${item.id} (${item.code}) stores ${item.stored}, rows say ${item.rows} (${difference > 0 ? '+' : ''}${difference}).`,
      );
    }
    logger.info(summaryLine(result, false));
    return result;
  }

  for (const item of differing) {
    // Conditional on what was read: a redemption that landed while this ran
    // makes the write miss, and the next run counts it. `_id` is an ObjectId, so
    // it is named as one. On a stored 0 the filter also accepts a null or absent
    // usedCount: Prisma reads an absent field as 0, so the two look the same
    // here, and a filter on 0 alone never matches an absent field (see
    // coupon-data.ts).
    const filter =
      item.stored === 0
        ? {
            _id: { $oid: item.id },
            $or: [{ usedCount: 0 }, { usedCount: null }, { usedCount: { $exists: false } }],
          }
        : { _id: { $oid: item.id }, usedCount: item.stored };
    const written = await prisma.$runCommandRaw({
      update: 'discount_codes',
      updates: [{ q: filter, u: { $set: { usedCount: item.rows } } }],
    });
    if (Number(written?.nModified ?? 0) === 1) {
      result.fixed += 1;
      logger.warning(
        `Coupon usage reconcile: coupon ${item.id} (${item.code}) stored usedCount ${item.stored}, rows said ${item.rows}. Set to ${item.rows}.`,
      );
    } else {
      logger.warning(
        `Coupon usage reconcile: coupon ${item.id} (${item.code}) changed while the run was working; left for the next run.`,
      );
    }
  }

  logger.info(summaryLine(result, true));
  return result;
};

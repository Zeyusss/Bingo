// The ratings refresh reads orders that changed state and takes their reviews out
// of the product and shop ratings. It runs every 15 minutes and used to read a
// rolling one-hour window of updatedAt with no memory of its own progress, so an
// hour in which it did not run - a deploy, an outage, a lock held past its TTL -
// took that hour's orders out of reach for good: a refunded buyer's review stayed
// counted on the product, and nothing ever revisited it.
//
// The window stays as the healthy-case bound. What it is bounded below by is a
// watermark: the start of the last pass that completed, kept in Mongo (not in
// Redis, which is the thing that was down when runs are missed).

export const RATINGS_WATERMARK_JOB_ID = "order-refresh-ratings";

// One hour, four ticks: a healthy run never reads less than its own cadence.
export const RATING_REFRESH_WINDOW_MS = 60 * 60 * 1000;

export const RATINGS_PAGE_SIZE = 100;
export const RATINGS_MAX_PAGES = 50;

// Where this pass reads from: the healthy window, or further back when the last
// complete pass is older than that. Never later than the window.
export const ratingsSince = (now: Date, watermark: Date | null): Date => {
  const healthy = new Date(now.getTime() - RATING_REFRESH_WINDOW_MS);
  if (!watermark) return healthy;
  return watermark.getTime() < healthy.getTime() ? watermark : healthy;
};

// An order whose state stopped standing, changed since `since`.
export const ratingsWhere = (since: Date) => ({
  updatedAt: { gte: since },
  OR: [
    { status: { not: "Paid" } },
    { refundStatus: { in: ["refunded", "disputed", "pending"] } },
    // Absent means never disputed, which is why this one is a not-null rather
    // than an unset(): a missing field is a standing order, not a lost one.
    { deliveryDisputedAt: { not: null } },
  ],
});

// The watermark of the last complete pass, or null if there has never been one.
// It is not swallowed on error: a pass that cannot read its place reads the
// healthy window instead, which is exactly the loss this fixes, so the run
// fails and comes back in fifteen minutes with its place intact.
export const readRatingsWatermark = async (db: any): Promise<Date | null> => {
  const row = await db.job_watermarks.findUnique({ where: { jobId: RATINGS_WATERMARK_JOB_ID } });
  return row?.watermark ?? null;
};

export const writeRatingsWatermark = async (db: any, at: Date): Promise<void> => {
  await db.job_watermarks.upsert({
    where: { jobId: RATINGS_WATERMARK_JOB_ID },
    update: { watermark: at },
    create: { jobId: RATINGS_WATERMARK_JOB_ID, watermark: at },
  });
};

// The place to store after a pass.
//
// A pass that read everything up to its own start covers everything written
// before it, so the next pass starts there. A pass that ran out of pages covers
// only up to the newest row it actually visited, and moving the watermark past
// that would skip the rest of the backlog - the same loss in a different shape.
export const nextWatermark = (args: {
  runStartedAt: Date;
  covered: Date;
  hitCap: boolean;
  previous: Date | null;
}): Date => {
  const candidate = args.hitCap ? args.covered : args.runStartedAt;
  const floor = args.previous ?? new Date(0);
  return candidate.getTime() > floor.getTime() ? candidate : floor;
};

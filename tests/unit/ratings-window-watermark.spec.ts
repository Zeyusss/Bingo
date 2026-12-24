// The ratings refresh read a rolling one-hour window of updatedAt with no memory
// of its own progress, so an hour in which it did not run - a deploy, an outage,
// a lock held past its TTL - took that hour's orders out of reach for good, and a
// refunded buyer's review stayed counted on the product.
//
// The fix is a watermark: the start of the last pass that completed, kept in
// Mongo, and read from when it is older than the healthy window.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { orders: {}, job_watermarks: {} },
}));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn(async () => true) }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  // scheduleJob marks a run as in flight for the cron dashboard (row 1387), so a
  // mock of this module has to carry those two or every registered job throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({ refreshRatingsForOrder: jest.fn() }));
// The job file pulls in the controllers' shared module for its other jobs, which
// constructs a Stripe client at import time. This spec never reaches it.
jest.mock("stripe", () => ({ __esModule: true, default: jest.fn(() => ({})) }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn(async () => true) }));

import { refreshStaleRatings } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import {
  RATING_REFRESH_WINDOW_MS,
  nextWatermark,
  ratingsSince,
  ratingsWhere,
} from "../../apps/order-service/src/utils/ratings-window";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-12-06T18:00:00Z");

const order = (id: string, updatedAt: Date) => ({ id, updatedAt });

const makeDb = (opts: {
  watermark?: Date | null;
  pages?: Array<Array<{ id: string; updatedAt: Date }>>;
}) => {
  const pages = [...(opts.pages ?? [[]])];
  const db = {
    job_watermarks: {
      findUnique: jest.fn(async () => (opts.watermark ? { watermark: opts.watermark } : null)),
      upsert: jest.fn(async (_args?: any) => ({})),
    },
    orders: {
      findMany: jest.fn(async (_args?: any) => (pages.length > 1 ? pages.shift()! : pages[0] ?? [])),
    },
  };
  return db;
};

describe("where a ratings pass reads from", () => {
  it("uses the healthy hour when the last pass is recent", () => {
    const since = ratingsSince(NOW, new Date(NOW.getTime() - 20 * 60 * 1000));
    expect(since.toISOString()).toBe(new Date(NOW.getTime() - RATING_REFRESH_WINDOW_MS).toISOString());
  });

  it("reads back to the last complete pass when the job missed runs", () => {
    // Three hours of no runs: a rolling hour would lose two of them.
    const watermark = new Date(NOW.getTime() - 3 * HOUR);
    expect(ratingsSince(NOW, watermark).toISOString()).toBe(watermark.toISOString());
  });

  it("uses the healthy hour when there has never been a pass", () => {
    expect(ratingsSince(NOW, null).toISOString()).toBe(
      new Date(NOW.getTime() - RATING_REFRESH_WINDOW_MS).toISOString()
    );
  });
});

describe("the sweep's own progress", () => {
  it("reads from the watermark instead of the window, and records its start", async () => {
    const watermark = new Date(NOW.getTime() - 5 * HOUR);
    const db = makeDb({ watermark, pages: [[]] });

    const result = await refreshStaleRatings({ prisma: db, now: () => NOW, refresh: async () => {} });

    expect(result.since.toISOString()).toBe(watermark.toISOString());
    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where.updatedAt.gte.toISOString()).toBe(watermark.toISOString());
    // A complete pass covers everything written before it started.
    expect(db.job_watermarks.upsert.mock.calls[0][0].update.watermark.toISOString()).toBe(NOW.toISOString());
  });

  it("records only how far it got when it runs out of pages", async () => {
    const reached = new Date(NOW.getTime() - 2 * HOUR);
    const db = makeDb({
      watermark: new Date(NOW.getTime() - 6 * HOUR),
      pages: [
        [order("a", new Date(NOW.getTime() - 4 * HOUR)), order("b", reached)],
        [order("c", new Date(NOW.getTime() - 1 * HOUR)), order("d", new Date(NOW.getTime() - 30 * 60 * 1000))],
      ],
    });

    const result = await refreshStaleRatings({
      prisma: db,
      now: () => NOW,
      pageSize: 2,
      maxPages: 1,
      refresh: async () => {},
    });

    expect(result.hitCap).toBe(true);
    // Stopping at the last row it read, not at "now", so the next pass continues
    // with the two it never reached instead of skipping them.
    expect(result.watermark.toISOString()).toBe(reached.toISOString());
    expect(db.job_watermarks.upsert.mock.calls[0][0].update.watermark.toISOString()).toBe(reached.toISOString());
  });

  it("stops the mark at the last row that refreshed, not the last row it read", async () => {
    // One order's refresh throws. The mark used to be taken from the page's last
    // row regardless, so the order that failed sat behind the new watermark and
    // was never read again unless it changed on its own.
    const a = new Date(NOW.getTime() - 4 * HOUR);
    const b = new Date(NOW.getTime() - 2 * HOUR);
    const db = makeDb({
      watermark: new Date(NOW.getTime() - 6 * HOUR),
      pages: [[order("a", a), order("b", b)]],
    });

    const result = await refreshStaleRatings({
      prisma: db,
      now: () => NOW,
      pageSize: 2,
      maxPages: 1,
      refresh: async (id: string) => {
        if (id === "b") throw new Error("ratings write failed");
      },
    });

    expect(result.watermark.toISOString()).toBe(a.toISOString());
    // And the next pass starts there, so the order that failed is read first.
    expect(result.watermark.getTime()).toBeLessThan(b.getTime());
    expect(db.job_watermarks.upsert.mock.calls[0][0].update.watermark.toISOString()).toBe(a.toISOString());
  });

  it("leaves the watermark alone when the pass fails", async () => {
    const db = makeDb({ watermark: new Date(NOW.getTime() - 2 * HOUR) });
    db.orders.findMany.mockRejectedValue(new Error("mongo is down"));

    await expect(refreshStaleRatings({ prisma: db, now: () => NOW })).rejects.toThrow("mongo is down");
    expect(db.job_watermarks.upsert).not.toHaveBeenCalled();
  });

  it("never moves the watermark backwards", () => {
    const previous = new Date(NOW.getTime() - HOUR);
    const next = nextWatermark({
      runStartedAt: NOW,
      covered: new Date(NOW.getTime() - 5 * HOUR),
      hitCap: true,
      previous,
    });
    expect(next.toISOString()).toBe(previous.toISOString());
  });

  it("refreshes every order it pages through", async () => {
    const db = makeDb({
      watermark: new Date(NOW.getTime() - 2 * HOUR),
      pages: [[order("a", new Date(NOW.getTime() - HOUR)), order("b", new Date(NOW.getTime() - 30 * 60 * 1000))]],
    });
    const seen: string[] = [];

    const result = await refreshStaleRatings({
      prisma: db,
      now: () => NOW,
      pageSize: 10,
      refresh: async (id) => { seen.push(id); },
    });

    expect(seen).toEqual(["a", "b"]);
    expect(result.refreshed).toBe(2);
  });
});

describe("the orders a pass reads", () => {
  it("takes the orders that stopped standing, changed since the window", () => {
    const since = new Date(NOW.getTime() - HOUR);
    const where: any = ratingsWhere(since);
    expect(where.updatedAt.gte.toISOString()).toBe(since.toISOString());
    const json = JSON.stringify(where.OR);
    expect(json).toContain("refunded");
    expect(json).toContain("disputed");
    expect(json).toContain("deliveryDisputedAt");
  });
});

// Row 184 / row 13 digests: the dedupe must be a calendar day, not a rolling
// 24 hours.
//
// The intent digest rides a daily cron (03:00) and the card digest rides an
// hourly one. With a 24h lookback the daily run saw the previous day's row as
// recent - it is exactly 24h old, and `gte` includes it - so the digest landed
// every other day, and a run starting a few hundred milliseconds early skipped
// too. On the hourly cron the same window drifted the seller reminder to ~25h.
// These tests pin the boundary in both directions.
import { reportUndeliveredCardOrders, reportUnresolvedIntents, startOfUtcDay } from '../../apps/order-service/src/jobs/lifecycle-alerts';
import { asPrismaClient } from "../helpers/interactive-transaction-fixture";

// The digests take the caller's logger so a digest that was not written leaves a
// line. These cases are not about that line, so they pass one that records
// nothing; the seam itself is covered in admin-recipient-filter.spec.ts.
const quietLog = () => ({ warning: jest.fn(), info: jest.fn(), error: jest.fn() });


type Stored = { receiverId: string; title: string; redirect_link?: string; createdAt: Date };

const makeDb = (now: number, opts: { orders?: any[]; admins?: any[]; seed?: Stored[] } = {}) => {
  const notifications: Stored[] = [...(opts.seed ?? [])];
  const db = {
    orders: {
      findMany: jest.fn().mockResolvedValue(opts.orders ?? [{ id: 'o1', shop: { sellerId: 's1' } }]),
      count: jest.fn().mockResolvedValue(1),
    },
    users: { findMany: jest.fn().mockResolvedValue(opts.admins ?? [{ id: 'a1' }]) },
    notifications: {
      // The real query: same receiver and title (and link when given), created
      // at or after the day start.
      findFirst: jest.fn(async ({ where }: any) =>
        notifications.find((n) =>
          n.receiverId === where.receiverId &&
          n.title === where.title &&
          (where.redirect_link === undefined || n.redirect_link === where.redirect_link) &&
          n.createdAt.getTime() >= where.createdAt.gte.getTime(),
        ) ?? null,
      ),
      // The reminder cap counts what was already sent for the order, any day.
      count: jest.fn(async ({ where }: any) =>
        notifications.filter((n) =>
          n.receiverId === where.receiverId &&
          n.title === where.title &&
          (where.redirect_link === undefined || n.redirect_link === where.redirect_link),
        ).length,
      ),
      create: jest.fn(async ({ data }: any) => {
        notifications.push({ ...data, createdAt: new Date(now) });
        return {};
      }),
    },
  };
  return { db, notifications };
};

const createdTitles = (db: any) => db.notifications.create.mock.calls.map((call: any) => call[0].data.title);

describe('dedupe window is the calendar day (rows 184, 13)', () => {
  it('starts the window at 00:00:00.000 UTC of the run date', () => {
    expect(startOfUtcDay(Date.parse('2026-12-06T00:00:00.500Z')).toISOString()).toBe('2026-12-06T00:00:00.000Z');
    expect(startOfUtcDay(Date.parse('2026-12-06T23:59:59.999Z')).toISOString()).toBe('2026-12-06T00:00:00.000Z');
    expect(startOfUtcDay(Date.parse('2026-12-05T23:59:59.999Z')).toISOString()).toBe('2026-12-05T00:00:00.000Z');
  });

  it('lets the daily intent digest land two days running, even when the second run starts early', async () => {
    const dayOne = Date.parse('2026-12-06T03:00:00.000Z');
    const first = makeDb(dayOne, { admins: [{ id: 'a1' }] });
    await reportUnresolvedIntents(asPrismaClient(first.db), quietLog(), dayOne);
    expect(createdTitles(first.db)).toHaveLength(1);

    // Next day, 500ms earlier than yesterday's run: the old 24h window skipped here.
    const dayTwo = Date.parse('2026-12-07T03:00:00.000Z') - 500;
    const second = makeDb(dayTwo, { admins: [{ id: 'a1' }], seed: first.notifications });
    await reportUnresolvedIntents(asPrismaClient(second.db), quietLog(), dayTwo);
    expect(createdTitles(second.db)).toHaveLength(1);

    // And the day after that.
    const dayThree = Date.parse('2026-12-08T03:00:00.000Z');
    const third = makeDb(dayThree, { admins: [{ id: 'a1' }], seed: second.notifications });
    await reportUnresolvedIntents(asPrismaClient(third.db), quietLog(), dayThree);
    expect(createdTitles(third.db)).toHaveLength(1);
  });

  it('still refuses a second intent digest on the same day', async () => {
    const morning = Date.parse('2026-12-06T03:00:00.000Z');
    const first = makeDb(morning, { admins: [{ id: 'a1' }] });
    await reportUnresolvedIntents(asPrismaClient(first.db), quietLog(), morning);
    const later = makeDb(Date.parse('2026-12-06T03:10:00.000Z'), { admins: [{ id: 'a1' }], seed: first.notifications });
    await reportUnresolvedIntents(asPrismaClient(later.db), quietLog(), Date.parse('2026-12-06T03:10:00.000Z'));
    expect(createdTitles(later.db)).toHaveLength(0);
  });

  it('reminds the seller again on the next day instead of drifting to ~25 hours', async () => {
    const yesterday = Date.parse('2026-12-06T10:37:00.000Z');
    const first = makeDb(yesterday);
    await reportUndeliveredCardOrders(asPrismaClient(first.db), quietLog(), yesterday);
    expect(createdTitles(first.db)).toEqual(['Paid order awaiting delivery', 'Paid card orders need delivery review']);

    // 900ms earlier than yesterday's run, 24h later: a 24h window skipped this run.
    const today = Date.parse('2026-12-07T10:37:00.000Z') - 900;
    const second = makeDb(today, { seed: first.notifications });
    await reportUndeliveredCardOrders(asPrismaClient(second.db), quietLog(), today);
    expect(createdTitles(second.db)).toEqual(['Paid order awaiting delivery', 'Paid card orders need delivery review']);

    // An hour later the same day: both already went out, so nothing new.
    const anHourLater = Date.parse('2026-12-07T11:37:00.000Z');
    const third = makeDb(anHourLater, { seed: second.notifications });
    await reportUndeliveredCardOrders(asPrismaClient(third.db), quietLog(), anHourLater);
    expect(createdTitles(third.db)).toHaveLength(0);
  });

  it('asks for notifications created since the start of the run day', async () => {
    const now = Date.parse('2026-12-06T03:00:00.000Z');
    const { db } = makeDb(now, { admins: [{ id: 'a1' }] });
    await reportUnresolvedIntents(asPrismaClient(db), quietLog(), now);
    expect(db.notifications.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        receiverId: 'a1',
        createdAt: { gte: new Date('2026-12-06T00:00:00.000Z') },
      }),
    }));
  });
});

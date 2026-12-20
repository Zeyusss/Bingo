// Row 184 / row 13 admin recipients.
//
// The digests used to filter admins with { role:'admin', isDeleted:false,
// isBlocked:false }. Prisma's Mongo connector will not return a document that
// does not carry a required field, whatever the operator: measured against a
// replica set, `isDeleted: false`, `isDeleted: { not: true }` and
// `NOT: [{ isDeleted: true }]` all return the same rows and all drop an admin
// row written before the columns existed, while a raw $ne:true aggregation does
// match it. So the query is role-only and the flags are decided in code.
//
// Two tests, deliberately separate: one on the query the job hands to Prisma, so
// restoring a Prisma-side flag filter fails it; one on the filter itself run over
// rows, so inverting the filter fails it. Neither models Prisma's semantics by
// hand, which is how the previous version stayed green while filtering out the
// wrong admin.
import { ADMIN_ROLE_WHERE, isActiveAdmin } from '../../packages/libs/notify/admin-active';
import {
  CARD_DELIVERY_ALERT_TITLE,
  CARD_DELIVERY_REMINDER_TITLE,
  reportUndeliveredCardOrders,
  reportUnresolvedIntents,
  UNRESOLVED_INTENT_ALERT_TITLE,
} from '../../apps/order-service/src/jobs/lifecycle-alerts';
import { asPrismaClient } from "../helpers/interactive-transaction-fixture";

// The digests take the caller's logger so a digest that was not written leaves a
// line. These cases are not about that line, so they pass one that records
// nothing; the seam itself is covered in admin-recipient-filter.spec.ts.
const quietLog = () => ({ warning: jest.fn(), info: jest.fn(), error: jest.fn() });


const now = Date.parse('2026-12-06T03:00:00.000Z');

// Admin rows the way the database has them: one written before the flags existed
// (the fields are simply absent), one with both false, one deleted, one blocked.
// Plus a seller, to show the role clause still applies.
const ADMIN_ROWS = [
  { id: 'legacy-admin', role: 'admin' },
  { id: 'explicit-admin', role: 'admin', isDeleted: false, isBlocked: false },
  { id: 'deleted-admin', role: 'admin', isDeleted: true, isBlocked: false },
  { id: 'blocked-admin', role: 'admin', isDeleted: false, isBlocked: true },
  { id: 'a-seller', role: 'seller', isDeleted: false, isBlocked: false },
];

const makeDb = () => {
  const notifications: { receiverId: string; title: string }[] = [];
  return {
    notifications,
    db: {
      orders: {
        findMany: jest.fn().mockResolvedValue([{ id: 'o1', shop: { sellerId: 's1' } }]),
        count: jest.fn().mockResolvedValue(1),
      },
      // Applies the role clause the way the database does, and nothing else: the
      // flags are not in the query, so the code has to decide them.
      users: { findMany: jest.fn(async ({ where }: any) => ADMIN_ROWS.filter((row) => row.role === where.role)) },
      notifications: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(async ({ data }: any) => {
          notifications.push({ receiverId: data.receiverId, title: data.title });
          return {};
        }),
      },
    },
  };
};

const recipientsOf = (notifications: { receiverId: string; title: string }[], title: string) =>
  notifications.filter((n) => n.title === title).map((n) => n.receiverId).sort();

describe('admin digest recipients (rows 184, 13)', () => {
  it('queries on the role alone and selects the flags instead of filtering on them', async () => {
    const { db } = makeDb();
    await reportUnresolvedIntents(asPrismaClient(db), quietLog(), now);
    expect(ADMIN_ROLE_WHERE).toEqual({ role: 'admin' });
    expect(db.users.findMany).toHaveBeenCalledWith({
      where: { role: 'admin' },
      select: { id: true, isDeleted: true, isBlocked: true },
    });
    // No flag key anywhere in the where, under any operator.
    const where = db.users.findMany.mock.calls[0][0].where;
    expect(Object.keys(where)).toEqual(['role']);
    expect(JSON.stringify(where)).not.toMatch(/isDeleted|isBlocked/);
  });

  it('keeps an admin row whose flags were never written and drops deleted, blocked and non-admin rows', () => {
    expect(isActiveAdmin({})).toBe(true); // flags absent, as on a legacy row
    expect(isActiveAdmin({ isDeleted: false, isBlocked: false })).toBe(true);
    expect(isActiveAdmin({ isDeleted: true, isBlocked: false })).toBe(false);
    expect(isActiveAdmin({ isDeleted: false, isBlocked: true })).toBe(false);
  });

  // The seam: findActiveAdmins answers [] both when there is no admin row and
  // when every admin row is soft-deleted or blocked. Either way a digest that
  // found something to report has nobody who can act on it, and returning the
  // count as though it had been written is the silent stop the two reconcile
  // alerts were fixed for (row 754).
  it('says which digest it could not write when no live admin is left', async () => {
    const { db, notifications } = makeDb();
    db.users.findMany.mockResolvedValue([
      { id: 'deleted-admin', role: 'admin', isDeleted: true, isBlocked: false },
      { id: 'blocked-admin', role: 'admin', isDeleted: false, isBlocked: true },
    ]);
    const log = quietLog();

    await reportUnresolvedIntents(asPrismaClient(db), log, now);

    expect(recipientsOf(notifications, UNRESOLVED_INTENT_ALERT_TITLE)).toEqual([]);
    expect(log.warning).toHaveBeenCalledTimes(1);
    expect(log.warning.mock.calls[0][0]).toContain(UNRESOLVED_INTENT_ALERT_TITLE);
    expect(log.warning.mock.calls[0][0]).toContain('was not written');
  });

  it('says which digest it could not write for the card escalation', async () => {
    const { db, notifications } = makeDb();
    db.users.findMany.mockResolvedValue([{ id: 'deleted-admin', role: 'admin', isDeleted: true, isBlocked: false }]);
    const log = quietLog();

    await reportUndeliveredCardOrders(asPrismaClient(db), log, now);

    expect(recipientsOf(notifications, CARD_DELIVERY_ALERT_TITLE)).toEqual([]);
    // The seller reminder still went out: only the admin escalation had nobody.
    expect(recipientsOf(notifications, CARD_DELIVERY_REMINDER_TITLE)).toEqual(['s1']);
    const lines = log.warning.mock.calls.map((call: any[]) => call[0]).join('\n');
    expect(lines).toContain(CARD_DELIVERY_ALERT_TITLE);
    expect(lines).toContain('was not written');
  });

  it('names the paid orders that have no shop to remind', async () => {
    const { db, notifications } = makeDb();
    db.orders.findMany.mockResolvedValue([{ id: 'o-no-shop', shop: null }]);
    const log = quietLog();

    await reportUndeliveredCardOrders(asPrismaClient(db), log, now);

    expect(recipientsOf(notifications, CARD_DELIVERY_REMINDER_TITLE)).toEqual([]);
    const lines = log.warning.mock.calls.map((call: any[]) => call[0]).join('\n');
    expect(lines).toContain('o-no-shop');
    expect(lines).toContain('no shop to remind');
  });

  it('says nothing when a live admin took both digests', async () => {
    const { db } = makeDb();
    const log = quietLog();

    await reportUnresolvedIntents(asPrismaClient(db), log, now);
    await reportUndeliveredCardOrders(asPrismaClient(db), log, now);

    expect(log.warning).not.toHaveBeenCalled();
  });

  it('sends both admin digests to the legacy admin as well as the explicit one, and the reminder to the seller', async () => {
    const { db, notifications } = makeDb();
    await reportUnresolvedIntents(asPrismaClient(db), quietLog(), now);
    await reportUndeliveredCardOrders(asPrismaClient(db), quietLog(), now);
    expect(recipientsOf(notifications, UNRESOLVED_INTENT_ALERT_TITLE)).toEqual(['explicit-admin', 'legacy-admin']);
    expect(recipientsOf(notifications, CARD_DELIVERY_ALERT_TITLE)).toEqual(['explicit-admin', 'legacy-admin']);
    expect(recipientsOf(notifications, CARD_DELIVERY_REMINDER_TITLE)).toEqual(['s1']);
  });
});

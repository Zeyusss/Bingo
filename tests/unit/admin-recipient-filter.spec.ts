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
import { ADMIN_ROLE_WHERE, isActiveAdmin } from '../../apps/order-service/src/jobs/lifecycle-alert-filters';
import {
  CARD_DELIVERY_ALERT_TITLE,
  CARD_DELIVERY_REMINDER_TITLE,
  reportUndeliveredCardOrders,
  reportUnresolvedIntents,
  UNRESOLVED_INTENT_ALERT_TITLE,
} from '../../apps/order-service/src/jobs/lifecycle-alerts';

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
    await reportUnresolvedIntents(db, now);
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

  it('sends both admin digests to the legacy admin as well as the explicit one, and the reminder to the seller', async () => {
    const { db, notifications } = makeDb();
    await reportUnresolvedIntents(db, now);
    await reportUndeliveredCardOrders(db, now);
    expect(recipientsOf(notifications, UNRESOLVED_INTENT_ALERT_TITLE)).toEqual(['explicit-admin', 'legacy-admin']);
    expect(recipientsOf(notifications, CARD_DELIVERY_ALERT_TITLE)).toEqual(['explicit-admin', 'legacy-admin']);
    expect(recipientsOf(notifications, CARD_DELIVERY_REMINDER_TITLE)).toEqual(['s1']);
  });
});

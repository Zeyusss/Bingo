jest.mock('@packages/libs/prisma', () => ({ __esModule: true, default: {} }));
import { CARD_METHOD_LABELS } from "@packages/utils/payment-method";
import { reportUndeliveredCardOrders } from '../../apps/order-service/src/jobs/lifecycle-alerts';
import { undeliveredCardWhere, unresolvedIntentAgeWhere } from '../../apps/order-service/src/jobs/lifecycle-alert-filters';
import { unset } from '@packages/libs/mongo/unset';
import { asPrismaClient } from "../helpers/interactive-transaction-fixture";

// The digests take the caller's logger so a digest that was not written leaves a
// line. These cases are not about that line, so they pass one that records
// nothing; the seam itself is covered in admin-recipient-filter.spec.ts.
const quietLog = () => ({ warning: jest.fn(), info: jest.fn(), error: jest.fn() });


const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-12-06T00:00:00Z');
const makeDb = () => ({
  orders: { findMany: jest.fn().mockResolvedValue([{ id: 'o1', shop: { sellerId: 's1' } }]), count: jest.fn().mockResolvedValue(2) },
  users: { findMany: jest.fn().mockResolvedValue([{ id: 'a1' }, { id: 'a2' }]) },
  notifications: { findFirst: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({}) },
});

describe('card delivery operational clock (row 13)', () => {
  it('reminds the seller and escalates a digest to all active admins without changing orders', async () => {
    const db = makeDb();
    await expect(reportUndeliveredCardOrders(asPrismaClient(db), quietLog(), now)).resolves.toEqual({ reminded: 1, overdue: 2 });
    expect(db.notifications.create).toHaveBeenCalledTimes(3);
    expect(db.notifications.create).toHaveBeenCalledWith({ data: expect.objectContaining({ receiverId: 's1', redirect_link: '/order/o1' }) });
    expect(db.notifications.create).toHaveBeenCalledWith({ data: expect.objectContaining({ receiverId: 'a2', message: expect.stringContaining('2 paid card') }) });
    expect(db.orders.count).toHaveBeenCalledWith({ where: undeliveredCardWhere(now, 7) });
  });
  it('does not repeat reminders or digests inside 24 hours', async () => {
    const db = makeDb(); db.notifications.findFirst.mockResolvedValue({ id: 'sent' });
    await reportUndeliveredCardOrders(asPrismaClient(db), quietLog(), now);
    expect(db.notifications.create).not.toHaveBeenCalled();
  });
  it('pages past 100 due orders instead of starving the next page', async () => {
    const db = makeDb();
    db.orders.findMany.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ id: `o${i}`, shop: null })))
      .mockResolvedValueOnce([{ id: 'next', shop: { sellerId: 's2' } }]);
    await reportUndeliveredCardOrders(asPrismaClient(db), quietLog(), now);
    expect(db.orders.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: { id: 'o99' }, skip: 1 }));
    expect(db.notifications.create).toHaveBeenCalledWith({ data: expect.objectContaining({ receiverId: 's2' }) });
  });
  it('propagates notification failure for job-run visibility and retry', async () => {
    const db = makeDb(); db.notifications.create.mockRejectedValueOnce(new Error('db down'));
    await expect(reportUndeliveredCardOrders(asPrismaClient(db), quietLog(), now)).rejects.toThrow('db down');
  });
});

describe('age filter shapes, not Mongo integration', () => {
  it('requires unresolved references at 48 hours, never null or missing references', () => {
    // No isDeleted predicate: a Prisma predicate on a required field cannot match
    // a row written before that column existed, so filtering on it here would
    // hide exactly the oldest rows this report exists to surface.
    expect(unresolvedIntentAgeWhere(now)).toEqual({ status: { in: ['pending_payment', 'abandoned'] },
      createdAt: { lte: new Date(now - 2 * DAY) }, paymentIntentId: { not: null } });
    expect(Object.keys(unresolvedIntentAgeWhere(now))).not.toContain('isDeleted');
  });
  it('includes absent or null delivery status and excludes delivered orders', () => {
    expect(undeliveredCardWhere(now)).toEqual({ status: 'Paid', paymentMethod: { in: [...CARD_METHOD_LABELS] }, isDeleted: false,
      createdAt: { lte: new Date(now - 5 * DAY) },
      AND: [{ OR: [unset('deliveryStatus'), { deliveryStatus: { not: 'Delivered' } }] }],
    });
  });
});

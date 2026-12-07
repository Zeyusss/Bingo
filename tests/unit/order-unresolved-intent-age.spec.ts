// Row 184 regression: execute the real cleanup entry point. Prisma, Stripe,
// cron, mail and logging are fakes, so these are orchestration/shape checks,
// not proof of Mongo matching, Stripe settlement or notification delivery.
jest.mock('@packages/libs/prisma', () => ({ __esModule: true, default: {
  orders: { findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
  users: { findMany: jest.fn() },
  notifications: { findFirst: jest.fn(), create: jest.fn() },
} }));
jest.mock('@packages/libs/lifecycle', () => ({ scheduleJob: jest.fn() }));
jest.mock('@packages/libs/cron-lock', () => ({ acquireCronLock: jest.fn().mockResolvedValue(true) }));
jest.mock('@packages/mail', () => ({ sendEmail: jest.fn() }));
jest.mock('@packages/libs/logs/structured-logger', () => ({ createLogger: () => ({
  info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn(), success: jest.fn(),
}) }));
jest.mock('../../apps/order-service/src/controllers/order/shared', () => ({ stripe: {} }));

import prisma from '@packages/libs/prisma';
import { cleanupAbandonedOrders, checkCardDelivery } from '../../apps/order-service/src/jobs/order-lifecycle.job';
import { unset } from '@packages/libs/mongo/unset';
import { refundDecidedAtAll } from '../../apps/order-service/src/utils/refund-obligations';

const db = prisma as any;
const DAY = 24 * 60 * 60 * 1000;

describe('unresolved intent age escape (row 184)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-06T00:00:00Z'));
    db.orders.findMany.mockResolvedValueOnce([{
      id: 'stuck-order', paymentIntentId: 'pi_unreadable', status: 'abandoned',
      createdAt: new Date(Date.now() - 90 * DAY),
    }]).mockResolvedValue([]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });
    db.orders.count.mockResolvedValue(1);
    db.users.findMany.mockResolvedValue([{ id: 'admin-1' }, { id: 'admin-2' }]);
    db.notifications.findFirst.mockResolvedValue(null);
    db.notifications.create.mockResolvedValue({});
  });
  afterEach(() => jest.restoreAllMocks());

  it('surfaces a permanently unresolved intent without loosening the delete guard', async () => {
    await cleanupAbandonedOrders();
    expect(db.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'abandoned', AND: [unset('paymentIntentId'), refundDecidedAtAll] }),
    }));
    expect(db.notifications.create).toHaveBeenCalledTimes(2);
    expect(db.notifications.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      receiverId: 'admin-2', redirect_link: '/dashboard/orders',
      message: expect.stringContaining('pi_unreadable'),
    }) });
    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where).toEqual(expect.objectContaining({
      status: { in: ['pending_payment', 'abandoned'] },
      createdAt: { lte: new Date(Date.now() - 2 * DAY) },
      paymentIntentId: { not: null },
    }));
    // No isDeleted predicate: on a required field Prisma cannot match a row that
    // predates the column, so filtering would hide the oldest unresolved intents.
    expect(Object.keys(where)).not.toContain('isDeleted');
  });
  it('sends no digest when the unresolved backlog is empty', async () => {
    db.orders.count.mockResolvedValue(0);
    await cleanupAbandonedOrders();
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it('does not repeat a digest within 24 hours', async () => {
    db.notifications.findFirst.mockResolvedValue({ id: 'already-told' });
    await cleanupAbandonedOrders();
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it('leaves a failed recipient unstamped so a later run can retry', async () => {
    db.notifications.create.mockRejectedValueOnce(new Error('write failed'));
    await expect(cleanupAbandonedOrders()).rejects.toThrow('write failed');
    expect(db.orders.updateMany).toHaveBeenCalledTimes(1);
  });

});


it('the exported card job entry point actually runs the card escalation helper', async () => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(2);
  db.notifications.findFirst.mockResolvedValue(null);
  db.notifications.create.mockResolvedValue({});
  db.users.findMany.mockResolvedValue([{ id: 'admin-1' }]);
  await expect(checkCardDelivery()).resolves.toEqual({ details: { reminded: 0, overdue: 2 } });
  expect(db.notifications.create).toHaveBeenCalledWith({ data: expect.objectContaining({
    title: 'Paid card orders need delivery review', receiverId: 'admin-1',
  }) });
});

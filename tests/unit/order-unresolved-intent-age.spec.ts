// Row 184 regression: execute the real cleanup entry point. Prisma, Stripe,
// cron, mail and logging are fakes, so these are orchestration/shape checks,
// not proof of Mongo matching, Stripe settlement or notification delivery.
jest.mock('@packages/libs/prisma', () => ({ __esModule: true, default: {
  orders: { findMany: jest.fn(), updateMany: jest.fn() },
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
import { cleanupAbandonedOrders } from '../../apps/order-service/src/jobs/order-lifecycle.job';
import { unset } from '@packages/libs/mongo/unset';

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
    db.users.findMany.mockResolvedValue([{ id: 'admin-1' }, { id: 'admin-2' }]);
    db.notifications.findFirst.mockResolvedValue(null);
    db.notifications.create.mockResolvedValue({});
  });
  afterEach(() => jest.restoreAllMocks());

  it('surfaces a permanently unresolved intent without loosening the delete guard', async () => {
    await cleanupAbandonedOrders();
    expect(db.orders.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'abandoned', AND: [unset('paymentIntentId')] }),
    }));
    expect(db.notifications.create).toHaveBeenCalledTimes(2);
    expect(db.notifications.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      receiverId: 'admin-2', redirect_link: '/dashboard/orders/stuck-order',
      message: expect.stringContaining('pi_unreadable'),
    }) });
    expect(db.orders.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: { in: ['pending_payment', 'abandoned'] },
        createdAt: { lte: new Date(Date.now() - 2 * DAY) },
        paymentIntentId: { not: null }, isDeleted: false,
      }),
    }));
  });
});

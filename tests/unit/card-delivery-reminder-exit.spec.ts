// The seller's "Paid order awaiting delivery" reminder went out once a day for
// as long as the order was not Delivered: a shipped order, or a cancelled one,
// kept nagging. It now stops when the order leaves the waiting state (shipped),
// and is capped at three as a BACKSTOP for an order that sits. The cap is not
// the design; the status change is the normal exit.
//
// The orders mock is an in-memory table that applies the where the job sends,
// and the notifications mock keeps what the job creates, so the counts are the
// job's real behaviour over simulated days.
jest.mock('@packages/libs/prisma', () => ({ __esModule: true, default: {} }));
import { reportUndeliveredCardOrders, CARD_DELIVERY_REMINDER_TITLE } from '../../apps/order-service/src/jobs/lifecycle-alerts';

// The digests take the caller's logger so a digest that was not written leaves a
// line. These cases are not about that line, so they pass one that records
// nothing; the seam itself is covered in admin-recipient-filter.spec.ts.
const quietLog = () => ({ warning: jest.fn(), info: jest.fn(), error: jest.fn() });


const DAY = 24 * 60 * 60 * 1000;
const day0 = Date.parse('2026-12-01T10:00:00Z');

const build = (order: any) => {
  const sent: any[] = [];
  const matches = (where: any) => {
    const waiting = where.AND[0].OR.some((arm: any) => {
      if (arm.deliveryStatus?.in) return arm.deliveryStatus.in.includes(order.deliveryStatus);
      if (arm.deliveryStatus?.not !== undefined) return order.deliveryStatus !== arm.deliveryStatus.not;
      // the absent arms
      return order.deliveryStatus === undefined || order.deliveryStatus === null;
    });
    return order.status === where.status && waiting;
  };
  let now = day0;
  const db = {
    orders: {
      findMany: jest.fn(async ({ where }: any) =>
        where.createdAt.lte.getTime() >= order.createdAt && matches(where) ? [{ id: order.id, shop: { sellerId: 's1' } }] : []),
      count: jest.fn(async () => 0),
    },
    users: { findMany: jest.fn(async () => []) },
    notifications: {
      findFirst: jest.fn(async ({ where }: any) =>
        sent.find((n) => n.receiverId === where.receiverId && n.title === where.title && n.at >= where.createdAt.gte.getTime()) ?? null),
      count: jest.fn(async ({ where }: any) =>
        sent.filter((n) => n.receiverId === where.receiverId && n.title === where.title && n.redirect_link === where.redirect_link).length),
      create: jest.fn(async ({ data }: any) => { sent.push({ ...data, at: now }); return data; }),
    },
  };
  return { db, sent, at: (t: number) => { now = t; return now; } };
};

const runDays = async (ctx: any, from: number, to: number) => {
  for (let d = from; d <= to; d++) await reportUndeliveredCardOrders(ctx.db, quietLog(), ctx.at(day0 + d * DAY));
};
const reminders = (ctx: any) => ctx.sent.filter((n: any) => n.title === CARD_DELIVERY_REMINDER_TITLE);

it('an order that ships after one reminder gets no second', async () => {
  const order = { id: 'o1', status: 'Paid', createdAt: day0, deliveryStatus: 'Ordered' };
  const ctx = build(order);
  await runDays(ctx, 5, 5);
  expect(reminders(ctx)).toHaveLength(1);
  order.deliveryStatus = 'Shipped';
  await runDays(ctx, 6, 12);
  expect(reminders(ctx)).toHaveLength(1);
});

it('an order that never moves gets three reminders and then stops (the backstop)', async () => {
  const order = { id: 'o2', status: 'Paid', createdAt: day0, deliveryStatus: undefined as any };
  const ctx = build(order);
  await runDays(ctx, 5, 20);
  expect(reminders(ctx)).toHaveLength(3);
});

it('a cancelled order is not reminded at all', async () => {
  const order = { id: 'o3', status: 'Paid', createdAt: day0, deliveryStatus: 'Cancelled' };
  const ctx = build(order);
  await runDays(ctx, 5, 8);
  expect(reminders(ctx)).toHaveLength(0);
});

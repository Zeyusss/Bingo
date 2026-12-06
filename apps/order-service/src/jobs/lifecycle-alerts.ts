import { unresolvedIntentAgeWhere } from './lifecycle-alert-filters';

const DAY_MS = 24 * 60 * 60 * 1000;
export const UNRESOLVED_INTENT_ALERT_TITLE = 'Checkout payment intents need manual review';

// A daily digest, not one notification per order. The total includes every
// matching order; the oldest twenty are samples, so growth cannot hide behind
// a fixed batch. No order or provider state is changed by this report.
export const reportUnresolvedIntents = async (prisma: any, now = Date.now()) => {
  const where = unresolvedIntentAgeWhere(now);
  const count = await prisma.orders.count({ where });
  if (!count) return 0;
  const orders = await prisma.orders.findMany({
    where, select: { id: true, paymentIntentId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 20,
  });
  const admins = await prisma.users.findMany({
    where: { role: 'admin', isDeleted: false, isBlocked: false }, select: { id: true },
  });
  for (const admin of admins) {
    const recent = await prisma.notifications.findFirst({ where: {
      receiverId: admin.id, title: UNRESOLVED_INTENT_ALERT_TITLE,
      createdAt: { gte: new Date(now - DAY_MS) },
    }, select: { id: true } });
    if (recent) continue;
    await prisma.notifications.create({ data: {
      title: UNRESOLVED_INTENT_ALERT_TITLE,
      message: `${count} checkout order(s) still reference an unresolved payment intent at least 48 hours after creation. Check the provider and reconcile before changing or deleting anything. No order was changed. Oldest ${orders.length}: ${orders.map((order: any) => `${order.id} (${order.paymentIntentId})`).join(', ')}`,
      creatorId: admin.id, receiverId: admin.id, redirect_link: '/dashboard/orders',
    } });
  }
  return count;
};

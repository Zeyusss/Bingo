// Entry for tests/e2e/paid-session-held.mjs. Seeds a card order that is paid and
// still pending_payment, with a case holding its money, then runs the real
// handlePaidOrderCannotComplete on it the way the webhook does when completion
// refuses the coupon. Prints what the function returned and what it left behind.
import { PrismaClient } from '@prisma/client';
import { adminRecipientId } from '@packages/libs/notify/admins';
import { handlePaidOrderCannotComplete } from '../../apps/order-service/src/controllers/order/shared';

const hex = () => [...Array(24)].map(() => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');

(async () => {
  const prisma: any = new PrismaClient();
  const sessionId = `held-${process.argv[2]}-${hex()}`;
  const order = await prisma.orders.create({
    data: {
      shopId: hex(), userId: hex(), products: [hex()], total: 120, status: 'pending_payment',
      paymentMethod: 'Credit Card', paymentIntentId: `pi_${sessionId}`, sessionId,
      fundsFrozenAt: new Date(), openCaseId: hex(),
      shippingAddressId: 'addr',
      shippingAddressSnapshot: { name: 'E2E', street: '1 Nile St', city: 'Cairo', country: 'Egypt', zip: '11311' },
      items: { create: [{ productId: hex(), quantity: 1, price: 120, selectedOptions: {} }] },
    },
  });
  // Same predicate the function uses to pick who to tell, so the expectation
  // follows the code rather than a second guess at it.
  const adminExists = (await adminRecipientId()) !== null;
  const before = await prisma.notifications.count({ where: { title: 'A coupon refund is held by a case' } });
  const returned = await handlePaidOrderCannotComplete({
    reason: 'coupon-unavailable', couponCode: 'HELD', sessionId,
    paymentReference: `pi_${sessionId}`, userId: order.userId, statuses: ['pending_payment'],
  });
  const after = await prisma.orders.findUnique({ where: { id: order.id } });
  const added = (await prisma.notifications.count({ where: { title: 'A coupon refund is held by a case' } })) - before;
  console.log(JSON.stringify({
    returned: returned ?? null, status: after.status, refundStatus: after.refundStatus ?? null,
    refundedMinor: after.refundedMinor ?? null, adminExists, notificationsAdded: added,
  }));
  await prisma.$disconnect();
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });

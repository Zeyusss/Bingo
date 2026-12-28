// Entry for tests/e2e/paid-session-held.mjs. Seeds a card order that is paid and
// still pending_payment - held by a case, or not - then runs the real
// handlePaidOrderCannotComplete on it the way the webhook does when completion
// refuses the coupon. Prints what the function returned and what it left behind.
//
//   node <bundle> held   <tag> <intentId>   an order a case holds
//   node <bundle> unheld <tag> <intentId>   the same order with no case on it
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { adminRecipientId } from '@packages/libs/notify/admins';
import { handlePaidOrderCannotComplete } from '../../apps/order-service/src/controllers/order/shared';

const hex = () => randomBytes(12).toString('hex');

// ObjectId-shaped on purpose: `address.id` is `@db.ObjectId`, and the order detail reads the
// address by this value when it is set - a bare string like 'addr' made that read raise P2023 and
// the route answer 400. No address row holds this id, so the read finds nothing.
const FIXTURE_ADDRESS_ID = '000000000000000000000000';

(async () => {
  const arg = process.argv[2];
  const mode = arg === 'held' || arg === 'unread' ? arg : 'unheld';
  const tag = process.argv[3];
  const intentId = process.argv[4];
  const prisma: any = new PrismaClient();
  const sessionId = `${mode}-${tag}-${hex()}`;
  // The unread mode has no orders on purpose: the function only reads the
  // provider when there is nothing left to close, which is the redelivery shape.
  const order = mode === 'unread' ? null : await prisma.orders.create({
    data: {
      shopId: hex(), userId: hex(), products: [hex()], total: 120, status: 'pending_payment',
      paymentMethod: 'Credit Card', paymentIntentId: intentId, sessionId,
      ...(mode === 'held' ? { fundsFrozenAt: new Date(), openCaseId: hex() } : {}),
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: 'E2E', street: '1 Nile St', city: 'Cairo', country: 'Egypt', zip: '11311' },
      items: { create: [{ productId: hex(), quantity: 1, price: 120, selectedOptions: {} }] },
    },
  });
  // Same predicate the function uses to pick who to tell, so the expectation
  // follows the code rather than a second guess at it.
  const adminExists = (await adminRecipientId()) !== null;
  const before = await prisma.notifications.count({ where: { title: 'A coupon refund is held by a case' } });
  const outcome = await handlePaidOrderCannotComplete({
    reason: 'coupon-unavailable', couponCode: 'HELD', sessionId,
    paymentReference: intentId, userId: order?.userId ?? hex(), statuses: ['pending_payment'],
  });
  const after = order ? await prisma.orders.findUnique({ where: { id: order.id } }) : null;
  const added = (await prisma.notifications.count({ where: { title: 'A coupon refund is held by a case' } })) - before;
  // The record that outlives Stripe's retries, keyed by the session.
  const obligation = await prisma.refund_obligations.findUnique({ where: { sessionId } });
  console.log(JSON.stringify({
    outcome, status: after?.status ?? null, refundStatus: after?.refundStatus ?? null,
    refundedMinor: after?.refundedMinor ?? null, adminExists, notificationsAdded: added,
    obligation: obligation
      ? { status: obligation.status, amountMinor: obligation.amountMinor, refundKey: obligation.refundKey, orders: obligation.orderIds.length }
      : null,
  }));
  await prisma.$disconnect();
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });

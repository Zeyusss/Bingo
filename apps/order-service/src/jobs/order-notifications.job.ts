import cron from 'node-cron';
import prisma from '@packages/libs/prisma';
import { sendEmail } from '@packages/mail';
import { createLogger } from '@packages/libs/logs/structured-logger';
import { acquireCronLock } from '@packages/libs/cron-lock';
import { recordJobRun } from '@packages/libs/job-runs';

const logger = createLogger('order-service');

// ─── The confirmation email and the seller/admin alerts ─────────────────────
// These used to be sent inside the Stripe webhook. A slow or unreachable SMTP
// server then held the delivery open until Stripe gave up, and a crash between
// marking the order paid and sending the mail lost it silently: the retry found
// the order already claimed and acknowledged it. Now the claim writes
// `notifyPendingAt` in the same transaction, and this job sends what is owed.
//
// The marker is what makes it safe to sweep: an order only appears here once
// something set `notifyPendingAt`, so orders from before this existed are never
// emailed late.
const MAX_ATTEMPTS = 5;
const BATCH = 25;

type OrderRow = {
  id: string;
  sessionId: string | null;
  shopId: string;
  userId: string;
  total: number;
  discountAmount: number | null;
  couponCode: string | null;
  shippingAddressSnapshot: any;
  paymentMethod: string | null;
  notifyAttempts: number;
  items: { productId: string; quantity: number; price: number; selectedOptions?: any }[];
};

export type NotifyDeps = {
  prisma: any;
  sendEmail: typeof sendEmail;
  logger: Pick<ReturnType<typeof createLogger>, 'info' | 'warning' | 'error'>;
};

const orderIdOf = (group: OrderRow[]) => group[0].id;

// One checkout session is one email: a cart from several shops becomes one
// order per shop, and the buyer should get one message naming all of them.
const buildEmail = async (
  deps: NotifyDeps,
  group: OrderRow[],
  buyer: { name: string; email: string },
) => {
  const first = group[0];
  const orderIds = group.map((order) => order.id);
  const userUiUrl = process.env.USER_UI_URL || 'http://localhost:3000';

  let shippingAddress = 'N/A';
  const snapshot = first.shippingAddressSnapshot as any;
  if (snapshot) {
    shippingAddress = `${snapshot.name}, ${snapshot.street}, ${snapshot.city}, ${snapshot.country}, ${snapshot.zip}`;
  }

  const discountAmount = group.reduce((sum, order) => sum + (order.discountAmount || 0), 0);
  const subtotal = group.reduce((sum, order) => sum + order.total, 0) + discountAmount;
  const shippingFee = 0;

  const productIds = group.flatMap((order) => order.items.map((item) => item.productId));
  const products = await deps.prisma.products.findMany({
    where: { id: { in: productIds } },
    select: { id: true, title: true },
  });
  const titleById = new Map<string, string>(products.map((p: any) => [p.id, p.title]));

  const orderItems = group.flatMap((order) =>
    order.items.map((item) => ({
      title: titleById.get(item.productId) || 'Product',
      quantity: item.quantity,
      price: item.price,
      selectedOptions: item.selectedOptions || {},
    })),
  );

  return {
    subject: 'Your Bingo Order Confirmation',
    template: 'order-confirmation',
    data: {
      name: buyer.name,
      orderId: first.id,
      orderDate: new Date().toLocaleDateString(),
      paymentMethod: first.paymentMethod ?? '',
      shippingAddress,
      couponCode: first.couponCode || null,
      subtotal,
      discountAmount,
      shippingFee,
      total: subtotal - discountAmount + shippingFee,
      orderItems,
      orderTrackingUrl: `${userUiUrl}/order/${first.id}`,
      orderIds,
      trackingLinks: orderIds.map((id) => ({ id, url: `${userUiUrl}/order/${id}` })),
    },
  };
};

// Sends what one session owes: the buyer's confirmation and, once per shop, the
// seller's alert, plus one for an admin. Returns false when the mail did not go
// out, which leaves the marker unset so the next run retries it.
const notifyGroup = async (deps: NotifyDeps, group: OrderRow[]): Promise<boolean> => {
  const orderId = orderIdOf(group);
  const buyer = await deps.prisma.users.findUnique({
    where: { id: group[0].userId },
    select: { name: true, email: true },
  });
  if (!buyer?.email) {
    deps.logger.error(
      `[order-notify] Order ${orderId} is owed a confirmation but user ${group[0].userId} has no email. Nothing to send.`,
    );
    return false;
  }

  const mail = await buildEmail(deps, group, buyer);
  const sent = await deps.sendEmail(buyer.email, mail.subject, mail.template, mail.data);
  if (!sent) {
    deps.logger.error(
      `[order-notify] Confirmation for order ${orderId} (${buyer.email}) did not send; it stays queued and retries.`,
    );
    return false;
  }

  try {
    const shopIds = [...new Set(group.map((order) => order.shopId))];
    const shops = await deps.prisma.shops.findMany({
      where: { id: { in: shopIds } },
      select: { id: true, sellerId: true },
    });
    const productIds = group.flatMap((order) => order.items.map((item) => item.productId));
    const products = await deps.prisma.products.findMany({
      where: { id: { in: productIds } },
      select: { id: true, title: true },
    });
    const titleById = new Map<string, string>(products.map((p: any) => [p.id, p.title]));

    for (const shop of shops) {
      const shopOrder = group.find((order) => order.shopId === shop.id);
      const firstItem = shopOrder?.items[0];
      const title = (firstItem && titleById.get(firstItem.productId)) || 'new item';
      await deps.prisma.notifications.create({
        data: {
          title: 'New Order Received',
          message: `A customer just ordered ${title} from your shop.`,
          creatorId: group[0].userId,
          receiverId: shop.sellerId,
          redirect_link: `/order/${shopOrder?.id ?? orderId}`,
        },
      });
    }

    const adminUser = await deps.prisma.users.findFirst({
      where: { role: 'admin' },
      select: { id: true },
    });
    if (adminUser) {
      await deps.prisma.notifications.create({
        data: {
          title: 'Platform Order Alert',
          message: `A new order was placed by ${buyer.name}`,
          creatorId: group[0].userId,
          receiverId: adminUser.id,
          redirect_link: `/dashboard/orders`,
        },
      });
    }
  } catch (error) {
    // The buyer already has their confirmation, so the orders are marked sent
    // and the seller alert is reported instead of being retried: resending the
    // email to retry a notification would mail the buyer twice.
    deps.logger.error(
      `[order-notify] Order ${orderId}: confirmation sent, but a seller or admin notification failed: ${error}`,
    );
  }

  return true;
};

export const runOrderNotifications = async (deps: NotifyDeps) => {
  const due = await deps.prisma.orders.findMany({
    where: {
      notifyPendingAt: { not: null },
      notifiedAt: null,
      notifyAttempts: { lt: MAX_ATTEMPTS },
    },
    orderBy: { notifyPendingAt: 'asc' },
    take: BATCH,
    include: { items: true },
  });

  if (due.length === 0) return { groups: 0, sent: 0, failed: 0, exhausted: 0 };

  const groups = new Map<string, OrderRow[]>();
  for (const order of due as OrderRow[]) {
    const key = order.sessionId ?? order.id;
    const list = groups.get(key) ?? [];
    list.push(order);
    groups.set(key, list);
  }

  let sent = 0;
  let failed = 0;
  // Groups at the attempt cap are not read at all (see the query above), so
  // there is nothing to count here: the run that hits the cap logs the ids.
  const exhausted = 0;

  for (const group of groups.values()) {
    const ids = group.map((order) => order.id);

    try {
      const ok = await notifyGroup(deps, group);
      if (ok) {
        await deps.prisma.orders.updateMany({
          where: { id: { in: ids } },
          data: { notifiedAt: new Date(), lastNotifyError: null },
        });
        sent += 1;
      } else {
        failed += 1;
        await deps.prisma.orders.updateMany({
          where: { id: { in: ids } },
          data: {
            notifyAttempts: { increment: 1 },
            lastNotifyError: 'confirmation email did not send',
          },
        });
        // Say it once, on the attempt that exhausts the retries: after this the
        // order drops out of the query and nobody would hear about it again.
        const attempts = Math.max(...group.map((order) => order.notifyAttempts ?? 0)) + 1;
        if (attempts >= MAX_ATTEMPTS) {
          deps.logger.error(
            `[order-notify] Order ${orderIdOf(group)} has failed ${attempts} times; it is no longer retried. Send its confirmation by hand.`,
          );
        }
      }
    } catch (error) {
      failed += 1;
      await deps.prisma.orders.updateMany({
        where: { id: { in: ids } },
        data: { notifyAttempts: { increment: 1 }, lastNotifyError: String(error).slice(0, 500) },
      });
      deps.logger.error(`[order-notify] Order ${orderIdOf(group)} failed to notify: ${error}`);
    }
  }

  return { groups: groups.size, sent, failed, exhausted };
};

// Every two minutes: a buyer waiting on a confirmation should not wait longer
// than that, and the work is a handful of reads when nothing is due.
export const orderNotificationsJob = cron.schedule('*/2 * * * *', async () => {
  if (!(await acquireCronLock('order-notifications', 4 * 60 * 1000))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const result = await runOrderNotifications({ prisma, sendEmail, logger });
    if (result.sent > 0 || result.failed > 0 || result.exhausted > 0) {
      logger.info(`[order-notify] ${JSON.stringify(result)} in ${Date.now() - started}ms`);
    }
    await recordJobRun('order_notifications', {
      status: 'Success',
      startedAt,
      durationMs: Date.now() - started,
      details: result,
    });
  } catch (error) {
    logger.error(`[order-notify] Sweep failed: ${error}`);
    await recordJobRun('order_notifications', {
      status: 'Failed',
      startedAt,
      durationMs: Date.now() - started,
      error: String(error),
    });
  }
});

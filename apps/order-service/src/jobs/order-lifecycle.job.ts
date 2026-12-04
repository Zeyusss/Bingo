import cron from 'node-cron';
import prisma from '@packages/libs/prisma';
import { unsubscribeUrlFor } from '@packages/utils/unsubscribe-token';
import { sendEmail } from '@packages/mail';
import { createLogger } from '@packages/libs/logs/structured-logger';
import { stripe } from '../controllers/order/shared';
import { releaseReservation, RESERVATION_MS } from '../utils/stock-reservation';
import { acquireCronLock } from '@packages/libs/cron-lock';
import { recordJobRun } from '@packages/libs/job-runs';
import { refreshRatingsForOrder } from '@packages/libs/ratings/standing-reviews';
import { unset } from "@packages/libs/mongo/unset";

const logger = createLogger('order-service');

// ─── Run bookkeeping ────────────────────────────────────────────────────────
// The admin dashboard reads these records to tell a job that stopped firing
// from one that keeps failing. A run that finds the lock held by another
// instance is not recorded: it did no work, and recording it as a success
// would hide a job that has silently stopped running its body.
type JobRunOutcome = { details?: Record<string, unknown>; skipped?: boolean };

const trackedRun = (jobId: string, job: () => Promise<JobRunOutcome>) => async () => {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  let outcome: JobRunOutcome;
  try {
    outcome = await job();
  } catch (error) {
    // The job logged the failure itself, with the ids needed to act on it.
    await recordJobRun(jobId, {
      status: 'Failed',
      startedAt,
      durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (outcome.skipped) return;
  await recordJobRun(jobId, {
    status: 'Success',
    startedAt,
    durationMs: Date.now() - started,
    details: outcome.details,
  });
};

// A pending_payment order outlives its checkout session (and its stock
// reservation) after this window, so the cron abandons it and frees the stock.
// Each read of the checkout session pushes that window forward (up to the cap
// in stock-reservation.ts) by stamping checkoutExpiresAt.
const ABANDONMENT_THRESHOLD_MS = RESERVATION_MS;
const RECOVERY_EMAIL_DELAY_MS = 60 * 60 * 1000;  // 1 hour after abandonment
// The product service's cart reminder enforces 24 hours between emails to the
// same buyer; this job honours the same window so the two never stack.
const CART_EMAIL_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const CLEANUP_AGE_DAYS = 30;

// ─── Job 1: Mark stale pending_payment orders as abandoned ───────────────────
// Runs every 15 minutes. Finds orders stuck in pending_payment past the
// reservation window (the buyer started checkout but never completed payment),
// marks them abandoned and gives their reserved stock back to the shelf.
// Intents that are still alive at Stripe: abandoning the order while one of
// these is open leaves a charged buyer with an "abandoned" order.
const LIVE_INTENT_STATUSES = new Set(['succeeded', 'processing', 'requires_capture']);

// --- One order out of pending_payment --------------------------------------
// Claims the transition and undoes what the checkout held. Exported with its
// dependencies injected so the batch behaviour is testable without a database.
export type AbandonOrderDeps = {
  prisma: Pick<typeof prisma, 'orders'>;
  stripe: Pick<typeof stripe, 'paymentIntents'>;
  releaseReservation: typeof releaseReservation;
  logger: Pick<ReturnType<typeof createLogger>, 'error' | 'warning' | 'info'>;
};

export const abandonOrder = async (
  orderId: string,
  order:
    | {
        sessionId: string | null;
        paymentIntentId: string | null;
        items: { productId: string; quantity: number }[];
      }
    | undefined,
  deps: AbandonOrderDeps = { prisma, stripe, releaseReservation, logger },
): Promise<boolean> => {
  // One order failing here must not stop the batch: an error on the first
  // order used to abort the loop, leaving every later order in this run still
  // pending_payment with its stock held until the next sweep.
  try {
    // Only the run that actually moves the order out of pending_payment
    // releases its reservation, so overlapping runs can never hand the same
    // stock back twice.
    const abandoned = await deps.prisma.orders.updateMany({
      where: { id: orderId, status: 'pending_payment' },
      data: { status: 'abandoned' },
    });
    if (abandoned.count === 0) return false;

    if (order && order.items.length > 0) {
      try {
        await deps.releaseReservation({
          sessionId: order.sessionId,
          items: order.items,
          reason: `order ${orderId} abandoned`,
        });
      } catch (releaseError) {
        // The order is abandoned but its stock is still held: say so with the
        // ids needed to hand it back by hand, and carry on with the batch.
        deps.logger.error(
          `[order-lifecycle] Order ${orderId} was abandoned but its stock reservation (session ${order.sessionId ?? "none"}) could not be released; release it by hand: ${releaseError}`,
        );
      }
    }

    // Its payment intent must die with the order: an abandoned checkout whose
    // intent stays open can still be paid later, which is a charge with no
    // live order behind it. Intents already past the point of cancelling
    // throw; the webhook owns those.
    if (order?.paymentIntentId) {
      try {
        await deps.stripe.paymentIntents.cancel(order.paymentIntentId);
      } catch (cancelError) {
        deps.logger.warning(
          `[order-lifecycle] Could not cancel payment intent ${order.paymentIntentId} of abandoned order ${orderId}: ${cancelError}`,
        );
      }
    }

    return true;
  } catch (orderError) {
    deps.logger.error(
      `[order-lifecycle] Could not abandon order ${orderId} this run; leaving it for the next sweep: ${orderError}`,
    );
    return false;
  }
};

const markAbandonedJob = cron.schedule('*/15 * * * *', trackedRun('order_mark_abandoned', async () => {
  try {
    if (!(await acquireCronLock('order-mark-abandoned', 10 * 60 * 1000))) return { skipped: true as const };
    const cutoff = new Date(Date.now() - ABANDONMENT_THRESHOLD_MS);

    const candidates = await prisma.orders.findMany({
      where: {
        status: 'pending_payment',
        OR: [
          { checkoutExpiresAt: { lt: new Date() } },
          // Orders written before the sliding window existed carry no expiry.
          { AND: [unset('checkoutExpiresAt')], createdAt: { lt: cutoff } },
        ],
      },
      select: {
        id: true,
        paymentIntentId: true,
        sessionId: true,
        items: { select: { productId: true, quantity: true } },
      },
      take: 50,
    });

    const abandonIds: string[] = [];
    for (const order of candidates) {
      if (order.paymentIntentId) {
        try {
          const intent = await stripe.paymentIntents.retrieve(order.paymentIntentId);
          if (LIVE_INTENT_STATUSES.has(intent.status)) {
            logger.warning(`[order-lifecycle] Not abandoning order ${order.id} (session ${order.sessionId}): its payment intent is ${intent.status}. The webhook completes these orders.`);
            continue;
          }
        } catch (checkError) {
          // Stripe unreachable: leave the order for the next run rather than
          // abandoning a checkout that may already be paid.
          logger.error(`[order-lifecycle] Could not check payment intent for order ${order.id}; skipping this run: ${checkError}`);
          continue;
        }
      }
      abandonIds.push(order.id);
    }

    const candidateById = new Map(candidates.map((order) => [order.id, order]));
    let abandonedCount = 0;
    for (const orderId of abandonIds) {
      if (await abandonOrder(orderId, candidateById.get(orderId))) {
        abandonedCount += 1;
      }
    }

    if (abandonedCount > 0) {
      logger.info(`[order-lifecycle] Marked ${abandonedCount} orders as abandoned`);
    }

    // Sweep: an order abandoned in an earlier run whose intent cancel failed
    // keeps a payable Stripe intent forever otherwise. Cancel whatever is
    // still open, and clear the reference once the intent is dead so this
    // list converges instead of re-reading the same orders every run.
    const staleIntentOrders = await prisma.orders.findMany({
      where: { status: 'abandoned', paymentIntentId: { not: null } },
      select: { id: true, paymentIntentId: true },
      take: 50,
    });
    for (const stale of staleIntentOrders) {
      if (!stale.paymentIntentId) continue;
      try {
        const intent = await stripe.paymentIntents.retrieve(stale.paymentIntentId);
        if (LIVE_INTENT_STATUSES.has(intent.status)) {
          // Money is moving or moved; the webhook owns this order and will
          // reopen it. Leave the reference for refunds and reconciliation.
          continue;
        }
        if (intent.status !== 'canceled') {
          await stripe.paymentIntents.cancel(stale.paymentIntentId);
          logger.info(`[order-lifecycle] Cancelled lingering payment intent ${stale.paymentIntentId} of abandoned order ${stale.id}`);
        }
        await prisma.orders.updateMany({
          where: { id: stale.id, status: 'abandoned' },
          data: { paymentIntentId: null },
        });
      } catch (sweepError) {
        logger.warning(`[order-lifecycle] Could not settle payment intent ${stale.paymentIntentId} of abandoned order ${stale.id}; next run retries: ${sweepError}`);
      }
    }

    return { details: { abandoned: abandonedCount } };
  } catch (error) {
    logger.error(`[order-lifecycle] markAbandonedJob failed: ${error}`);
    throw error;
  }
}));

// ─── Job 2: Send recovery emails for abandoned orders ────────────────────────
// Runs every 30 minutes. Finds abandoned orders where no recovery email has been
// sent yet and the order has been abandoned for at least 1 hour.
// Fetches product details for the email template, sends the email, marks sentAt.
const sendRecoveryEmailsJob = cron.schedule('*/30 * * * *', trackedRun('order_recovery_emails', async () => {
  try {
    if (!(await acquireCronLock('order-recovery-emails', 25 * 60 * 1000))) return { skipped: true as const };
    const cutoff = new Date(Date.now() - RECOVERY_EMAIL_DELAY_MS);

    const abandonedOrders = await prisma.orders.findMany({
      where: {
        status: 'abandoned',
        AND: [unset('recoveryEmailSentAt')],
        updatedAt: { lt: cutoff },
      },
      include: {
        items: true,
        user: {
          select: { id: true, name: true, email: true },
        },
      },
    });

    if (abandonedOrders.length === 0) return {};

    logger.info(`[order-lifecycle] Sending recovery emails for ${abandonedOrders.length} abandoned orders`);

    for (const order of abandonedOrders) {
      try {
        if (!order.user?.email) continue;

        // A payment can land after abandonment; never email a paid buyer
        // about an "unpaid" order. The webhook completes these orders.
        if (order.paymentIntentId) {
          try {
            const intent = await stripe.paymentIntents.retrieve(order.paymentIntentId);
            if (LIVE_INTENT_STATUSES.has(intent.status)) {
              logger.warning(`[order-lifecycle] Skipping recovery email for order ${order.id}: its payment intent is ${intent.status}.`);
              continue;
            }
          } catch (checkError) {
            logger.error(`[order-lifecycle] Could not check payment intent for order ${order.id}; skipping recovery this run: ${checkError}`);
            continue;
          }
        }

        // The opt-out recorded for cart reminders covers recovery emails too,
        // and so does their cooldown. Two systems email the same buyer about
        // the same cart: this job, an hour after the order is abandoned, and
        // the product service's daily cart reminder. Each kept its own "sent"
        // marker, so both sent and the buyer got the same reminder twice.
        const cartRecord = await prisma.abandoned_carts.findUnique({
          where: { userId: order.userId },
          select: { emailOptOut: true, emailSentAt: true },
        });
        if (cartRecord?.emailOptOut) continue;
        if (
          cartRecord?.emailSentAt &&
          Date.now() - cartRecord.emailSentAt.getTime() < CART_EMAIL_COOLDOWN_MS
        ) {
          // The cart reminder already went out recently; this one would be the
          // second email about one cart. Mark it handled so the job stops
          // looking at it, without claiming an email we did not send.
          await prisma.orders
            .updateMany({
              where: { id: order.id, AND: [unset('recoveryEmailSentAt')] },
              data: { recoveryEmailSentAt: new Date() },
            })
            .catch((markError: any) =>
              logger.error(`[order-lifecycle] Could not mark order ${order.id} as handled after the cart reminder already went out; the next run may email the same cart again: ${markError}`),
            );
          logger.info(`[order-lifecycle] Skipped recovery email for order ${order.id}: the cart reminder already went out.`);
          continue;
        }

        // Fetch product details for email (title + image)
        const productIds = order.items.map((i) => i.productId);
        const products = await prisma.products.findMany({
          where: { id: { in: productIds } },
          select: { id: true, title: true, images: true },
        });
        const productById = new Map(products.map((p) => [p.id, p]));

        const cartItems = order.items.map((item) => {
          const product = productById.get(item.productId);
          return {
            name: product?.title || 'Product',
            image: (product?.images as { url: string }[])?.[0]?.url || null,
            quantity: item.quantity,
            price: item.price,
          };
        });

        const cartUrl = `${process.env.USER_UI_URL || 'http://localhost:3000'}/cart`;
        const unsubscribeUrl = unsubscribeUrlFor(order.userId);

        const sent = await sendEmail(
          order.user.email,
          "You left something behind at Bingo!",
          'abandoned-cart',
          {
            userName: order.user.name || 'there',
            cartItems,
            totalAmount: order.total,
            cartUrl,
            unsubscribeUrl,
          }
        );

        // sendEmail swallows delivery failures and returns false; an
        // unconditional stamp would silence the retry for good.
        if (!sent) {
          logger.error(`[order-lifecycle] Recovery email for order ${order.id} was not sent; will retry on the next run.`);
          continue;
        }

        await prisma.orders.update({
          where: { id: order.id },
          data: { recoveryEmailSentAt: new Date() },
        });

        // Tell the cart reminder's own marker too, so it does not send the
        // same email a few hours later.
        await prisma.abandoned_carts
          .upsert({
            where: { userId: order.userId },
            update: { emailSentAt: new Date(), emailCount: { increment: 1 } },
            create: { userId: order.userId, emailSentAt: new Date(), emailCount: 1 },
          })
          .catch((markError: any) =>
            logger.error(`[order-lifecycle] Could not stamp the cart reminder marker for order ${order.id}: ${markError}`),
          );

        logger.info(`[order-lifecycle] Recovery email sent for order ${order.id} to ${order.user.email}`);
      } catch (orderError) {
        logger.error(`[order-lifecycle] Failed to send recovery email for order ${order.id}: ${orderError}`);
      }
    }
    return {};
  } catch (error) {
    logger.error(`[order-lifecycle] sendRecoveryEmailsJob failed: ${error}`);
    throw error;
  }
}));

// ─── Job 5: Remind about, then auto-confirm, delivered COD receipts ──────────
// Runs every hour. A delivered cash-on-delivery order becomes Paid when the
// buyer confirms receipt; a buyer who never taps anything must not hold the
// seller's money forever, so the order auto-confirms 7 days after delivery.
// One reminder goes to the buyer at day 5. An open dispute stops both.
const RECEIPT_REMINDER_AFTER_MS = 5 * 24 * 60 * 60 * 1000;
const RECEIPT_AUTO_CONFIRM_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export const confirmDeliveredReceiptsJob = cron.schedule('17 * * * *', trackedRun('order_confirm_delivered', async () => {
  try {
    if (!(await acquireCronLock('order-confirm-delivered', 50 * 60 * 1000))) return { skipped: true as const };
    const candidates = await prisma.orders.findMany({
      where: {
        paymentMethod: 'Cash on Delivery',
        status: 'Pending',
        deliveryStatus: 'Delivered',
        deliveredAt: { not: null },
        AND: [unset('deliveryDisputedAt')],
      },
      select: {
        id: true,
        userId: true,
        deliveredAt: true,
        deliveryConfirmReminderSentAt: true,
      },
      take: 100,
    });

    const now = Date.now();
    for (const order of candidates) {
      const deliveredMs = now - order.deliveredAt!.getTime();
      try {
        if (deliveredMs >= RECEIPT_AUTO_CONFIRM_AFTER_MS) {
          // Claim while still Pending so a buyer tap cannot double-transition.
          // deliveryDisputedAt: null is re-checked at the claim: a dispute
          // opened after the read must not be auto-confirmed into Paid.
          const claimed = await prisma.orders.updateMany({
            where: { id: order.id, status: 'Pending', AND: [unset('deliveryDisputedAt')] },
            data: { status: 'Paid', deliveryConfirmedAt: new Date(), updatedAt: new Date() },
          });
          if (claimed.count === 1) {
            logger.info(`[order-lifecycle] Auto-confirmed receipt for COD order ${order.id} 7 days after delivery.`);
          }
        } else if (deliveredMs >= RECEIPT_REMINDER_AFTER_MS && !order.deliveryConfirmReminderSentAt) {
          const stamped = await prisma.orders.updateMany({
            where: { id: order.id, AND: [unset('deliveryConfirmReminderSentAt')] },
            data: { deliveryConfirmReminderSentAt: new Date() },
          });
          if (claimedReminder(stamped)) {
            try {
              await prisma.notifications.create({
                data: {
                  title: 'Did your order arrive?',
                  message: `Order ${order.id} was delivered a few days ago. Please confirm you received it, or tell us if there is a problem. If we do not hear from you, it will be marked as received automatically.`,
                  creatorId: order.userId,
                  receiverId: order.userId,
                  redirect_link: `/order/${order.id}`,
                },
              });
              logger.info(`[order-lifecycle] Sent receipt reminder for COD order ${order.id}.`);
            } catch (notifyError) {
              // The stamp is only there to stop a second reminder; if the
              // notification never landed, put it back so the next run tries
              // again. Otherwise the buyer is auto-confirmed at day 7 without
              // ever being asked.
              await prisma.orders
                .updateMany({
                  where: { id: order.id, status: 'Pending' },
                  data: { deliveryConfirmReminderSentAt: null },
                })
                .catch((rollbackError: any) =>
                  logger.error(`[order-lifecycle] Receipt reminder for COD order ${order.id} failed and its stamp could not be rolled back; the buyer may be auto-confirmed at day 7 without being asked: ${rollbackError}`),
                );
              logger.error(`[order-lifecycle] Receipt reminder for COD order ${order.id} failed; will retry next run: ${notifyError}`);
            }
          }
        }
      } catch (orderError) {
        logger.error(`[order-lifecycle] Failed to process receipt confirmation for order ${order.id}: ${orderError}`);
      }
    }
    return {};
  } catch (error) {
    logger.error(`[order-lifecycle] confirmDeliveredReceiptsJob failed: ${error}`);
    throw error;
  }
}));

// updateMany raced with a buyer action; only the winner notifies.
function claimedReminder(result: { count: number }) {
  return result.count === 1;
}

// ─── Job 4: Reconcile cancelled orders whose refund was never settled ────────
// Runs every 30 minutes. A cancellation that crashes between the Stripe call
// and the status write leaves the order Cancelled with refundStatus "pending"
// forever. This job asks the provider for the truth: a refund that exists at
// Stripe is recorded as refunded; one that is still unsettled after a day is
// handed to an admin exactly once.
const REFUND_CHECK_DELAY_MS = 15 * 60 * 1000;
const REFUND_MANUAL_AFTER_MS = 24 * 60 * 60 * 1000;

export const reconcileRefundsJob = cron.schedule('*/30 * * * *', trackedRun('order_reconcile_refunds', async () => {
  try {
    if (!(await acquireCronLock('order-reconcile-refunds', 25 * 60 * 1000))) return { skipped: true as const };
    const checkAfter = new Date(Date.now() - REFUND_CHECK_DELAY_MS);

    const pendingRefunds = await prisma.orders.findMany({
      where: {
        status: 'Cancelled',
        refundStatus: 'pending',
        updatedAt: { lt: checkAfter },
      },
      select: {
        id: true,
        paymentMethod: true,
        paymentIntentId: true,
        // The order's share decides which refund on a shared intent is its own.
        total: true,
        updatedAt: true,
      },
      take: 50,
    });

    if (pendingRefunds.length === 0) return {};

    const { refundAlreadyIssued } = require('../utils/processRefund');

    for (const order of pendingRefunds) {
      try {
        let state = null;
        try {
          state = await refundAlreadyIssued({
            id: order.id,
            paymentMethod: order.paymentMethod,
            paymentIntentId: order.paymentIntentId,
            total: order.total,
          });
        } catch { /* unknown: try again next run */ }

        if (state === true) {
          // The money did move; only the status write was lost.
          await prisma.orders.updateMany({
            where: { id: order.id, refundStatus: 'pending' },
            data: { refundStatus: 'refunded' },
          });
          logger.info(`[order-lifecycle] Reconciled refund for order ${order.id}: refunded at the provider.`);
          continue;
        }

        // No refund at the provider (or nobody can say) for over a day: this
        // is a person-with-keys job now. "manual" is the dedupe marker, so the
        // admin is notified exactly once.
        if (order.updatedAt.getTime() < Date.now() - REFUND_MANUAL_AFTER_MS) {
          const marked = await prisma.orders.updateMany({
            where: { id: order.id, refundStatus: 'pending' },
            data: { refundStatus: 'manual' },
          });
          if (marked.count !== 1) continue;

          logger.error(`[order-lifecycle] Order ${order.id} is Cancelled but its refund could not be confirmed for over 24h; marked refundStatus "manual".`);
          try {
            const adminUser = await prisma.users.findFirst({
              where: { role: 'admin' },
              select: { id: true },
            });
            if (adminUser) {
              await prisma.notifications.create({
                data: {
                  title: 'Cancelled order refund needs manual settling',
                  message: `Order ${order.id} was cancelled over 24 hours ago, but no refund could be confirmed at the payment provider. Check Stripe and settle the refund manually.`,
                  creatorId: adminUser.id,
                  receiverId: adminUser.id,
                  redirect_link: `/dashboard/orders`,
                },
              });
            }
          } catch (notifyError) {
            logger.error(`[order-lifecycle] Failed to notify admin about unsettled refund for order ${order.id}: ${notifyError}`);
          }
        }
      } catch (orderError) {
        logger.error(`[order-lifecycle] Failed to reconcile refund for order ${order.id}: ${orderError}`);
      }
    }
    return {};
  } catch (error) {
    logger.error(`[order-lifecycle] reconcileRefundsJob failed: ${error}`);
    throw error;
  }
}));

// ─── Job 3: Clean up old abandoned orders ────────────────────────────────────
// Runs once daily at 3am. Soft-deletes abandoned orders older than 30 days
// to prevent DB bloat, while preserving the data for analytics via isDeleted flag.
const cleanupAbandonedOrdersJob = cron.schedule('0 3 * * *', trackedRun('order_cleanup_abandoned', async () => {
  try {
    if (!(await acquireCronLock('order-cleanup-abandoned', 23 * 60 * 60 * 1000))) return { skipped: true as const };
    const cutoff = new Date(Date.now() - CLEANUP_AGE_DAYS * 24 * 60 * 60 * 1000);

    const result = await prisma.orders.updateMany({
      where: {
        status: 'abandoned',
        createdAt: { lt: cutoff },
        isDeleted: false,
      },
      data: {
        isDeleted: true,
        deletedAt: new Date(),
      },
    });

    if (result.count > 0) {
      logger.info(`[order-lifecycle] Soft-deleted ${result.count} old abandoned orders`);
    }

    return { details: { deleted: result.count } };
  } catch (error) {
    logger.error(`[order-lifecycle] cleanupAbandonedOrdersJob failed: ${error}`);
    throw error;
  }
}));


// ─── Job 5: Take reviews off orders that stopped standing ────────────────────
// Runs every 15 minutes. A review counts only while its buyer's order is
// delivered and still stands; a cancellation, refund or chargeback has to take
// that review back out of the product's and the shop's rating. Orders change
// state in several places (webhooks, seller and buyer cancels, disputes, the
// refund reconciliation job), so this picks up whatever they wrote instead of
// every path having to remember to.
const RATING_REFRESH_WINDOW_MS = 60 * 60 * 1000;

export const refreshStaleRatingsJob = cron.schedule('*/15 * * * *', trackedRun('order_refresh_ratings', async () => {
  try {
    if (!(await acquireCronLock('order-refresh-ratings', 10 * 60 * 1000))) return { skipped: true as const };

    const since = new Date(Date.now() - RATING_REFRESH_WINDOW_MS);
    const where = {
      updatedAt: { gte: since },
      OR: [
        { status: { not: 'Paid' } },
        { refundStatus: { in: ['refunded', 'disputed', 'pending'] } },
        { deliveryDisputedAt: { not: null } },
      ],
    };

    // Page through the whole window. A single take:100 left everything past the
    // first hundred orders unvisited, and their updatedAt had already moved out
    // of the window by the next run, so a refunded buyer's review could stay
    // counted for good.
    let cursor: string | undefined;
    let refreshed = 0;
    for (let page = 0; page < 50; page++) {
      const batch = await prisma.orders.findMany({
        where,
        select: { id: true },
        orderBy: { id: 'asc' },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      if (batch.length === 0) break;

      for (const order of batch) {
        try {
          await refreshRatingsForOrder(prisma, order.id);
          refreshed++;
        } catch (orderError) {
          logger.error(`[order-lifecycle] Could not refresh ratings for order ${order.id}: ${orderError}`);
        }
      }

      cursor = batch[batch.length - 1].id;
      if (batch.length < 100) break;
    }

    if (refreshed > 0) {
      logger.info(`[order-lifecycle] Refreshed ratings for ${refreshed} changed order(s)`);
    }

    return { details: { refreshed } };
  } catch (error) {
    logger.error(`[order-lifecycle] refreshStaleRatingsJob failed: ${error}`);
    throw error;
  }
}));

export { markAbandonedJob, sendRecoveryEmailsJob, cleanupAbandonedOrdersJob };

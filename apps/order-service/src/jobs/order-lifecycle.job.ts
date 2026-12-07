import { reportUnresolvedIntents, reportUndeliveredCardOrders } from './lifecycle-alerts';
import { scheduleJob } from '@packages/libs/lifecycle';
import prisma from '@packages/libs/prisma';
import { unsubscribeUrlFor } from '@packages/utils/unsubscribe-token';
import { sendEmail } from '@packages/mail';
import { createLogger } from '@packages/libs/logs/structured-logger';
import { stripe } from '../controllers/order/shared';
import { releaseReservation, RESERVATION_MS } from '../utils/stock-reservation';
import { acquireCronLock } from '@packages/libs/cron-lock';
import { recordJobRun } from '@packages/libs/job-runs';
import { refreshRatingsForOrder } from '@packages/libs/ratings/standing-reviews';
import {
  RATINGS_MAX_PAGES,
  RATINGS_PAGE_SIZE,
  nextWatermark,
  ratingsSince,
  ratingsWhere,
  readRatingsWatermark,
  writeRatingsWatermark,
} from '../utils/ratings-window';
import { unset } from "@packages/libs/mongo/unset";
import { reconcileCouponUsage } from '../utils/coupon-usage-reconcile';
import { reconcileReservedStock } from '../utils/stock-reconcile';
import { releaseCouponClaim, sweepExpiredCouponClaims } from '../utils/coupon-claim';
import { noCaseHoldsTheMoney } from '../utils/case-rules';
import { orderTotalMinor } from '../utils/order-refund-record';
import {
  recoveryEmailBackoffMs,
  recoveryEmailClaimWhere,
  recoveryEmailPage,
  RECOVERY_EMAIL_MAX_ATTEMPTS,
} from '../utils/recovery-email-filters';
import { buyerRefundCopy, type BuyerRefundState, type SettleState } from '../utils/buyer-refund-copy';
import { receiptSweepQuery } from '../utils/receipt-reminder-filters';
import type { RefundIssuedAnswer, RefundProviderState } from '../utils/processRefund';
import { adminRecipient } from '@packages/libs/notify/admins';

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
// An intent in one of these states has money moving or moved: the webhook owns
// the order and will complete it.
const LIVE_INTENT_STATUSES = new Set(['succeeded', 'processing', 'requires_capture']);
// A buyer sitting in a 3-D Secure challenge is mid-payment too, so the order is
// not closed under them. The intent is cancelled later, by the sweep, once the
// challenge has had a grace period past the checkout window: otherwise an
// abandoned challenge would hold its intent forever and starve the sweep.
const CHALLENGE_GRACE_MS = 15 * 60 * 1000;

// --- One order out of pending_payment --------------------------------------
// Claims the transition and undoes what the checkout held. Exported with its
// dependencies injected so the batch behaviour is testable without a database.
export type AbandonOrderDeps = {
  prisma: Pick<typeof prisma, 'orders'>;
  stripe: Pick<typeof stripe, 'paymentIntents'>;
  releaseReservation: typeof releaseReservation;
  // Optional so the existing batch tests keep their shape: without it the real
  // release runs, and a failure there only logs.
  releaseCouponClaim?: typeof releaseCouponClaim;
  logger: Pick<ReturnType<typeof createLogger>, 'error' | 'warning' | 'info'>;
};

// How many orders of this checkout session are still waiting to be paid. One
// session's orders share a single payment intent, so this is what decides
// whether that intent can be cancelled yet. An error counts as "still
// pending": the intent survives a run and the sweep retries it, which is
// better than cancelling under a buyer who is paying.
const countPendingSiblings = async (
  deps: Pick<AbandonOrderDeps, 'prisma' | 'logger'>,
  sessionId: string | null,
): Promise<number> => {
  if (!sessionId) return 0;
  try {
    return await deps.prisma.orders.count({
      where: { sessionId, status: 'pending_payment' },
    });
  } catch (error) {
    deps.logger.error(
      `[order-lifecycle] Could not check the other orders of session ${sessionId}; keeping its payment intent: ${error}`,
    );
    return 1;
  }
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
    // The stock goes back first, and the order leaves pending_payment only once
    // it has. Marking the order abandoned first took it out of the sweep's set
    // before the units were back: a release that failed was logged and never
    // tried again, and the order was gone from the only query that looks for it.
    // Releasing first is safe for overlapping runs because a release happens
    // once per row, not once per order status.
    if (order && order.items.length > 0) {
      const released = await deps.releaseReservation({
        sessionId: order.sessionId,
        items: order.items,
        reason: `order ${orderId} abandoned`,
      });
      // A row the counter could not cover stays held, and the order stays
      // pending_payment so the next sweep tries again once the reserved stock
      // reconcile has raised the counter to the held rows. Nothing drops it: the
      // sweep re-selects pending_payment every run and there is no attempt limit
      // on this path.
      const stuck = Number((released as { stuck?: number } | undefined)?.stuck ?? 0);
      if (stuck > 0) {
        deps.logger.warning(
          `[order-lifecycle] Order ${orderId} keeps its stock reservation: ${stuck} row(s) could not be released (session ${order.sessionId ?? "none"}). The release logged why for each row, and only one of those reasons is a counter that does not cover it. The order stays pending_payment and the next sweep retries.`,
        );
        return false;
      }
    }

    const abandoned = await deps.prisma.orders.updateMany({
      // Never a stamped order: abandoning it is what feeds the intent sweep,
      // which would cancel and refund it an hour later.
      where: { id: orderId, status: 'pending_payment', AND: [notAwaitingReconciliation()] },
      data: { status: 'abandoned' },
    });
    if (abandoned.count === 0) return false;

    // The coupon use this checkout held goes back with its stock. A claim whose
    // session is gone would otherwise keep the buyer's allowance spent for its
    // whole window, and the buyer would be refused the code they never used.
    if (order?.sessionId) {
      try {
        await (deps.releaseCouponClaim ?? releaseCouponClaim)({
          prisma: deps.prisma as any,
          sessionId: order.sessionId,
        });
      } catch (claimError) {
        deps.logger.error(
          `[order-lifecycle] Order ${orderId} was abandoned but the coupon use its session ${order.sessionId} held could not be released; its expiry will: ${claimError}`,
        );
      }
    }

    // Its payment intent must die with the order: an abandoned checkout whose
    // intent stays open can still be paid later, which is a charge with no
    // live order behind it. Intents already past the point of cancelling
    // throw; the webhook owns those.
    //
    // A session's orders share one intent, so a sibling that is still pending
    // keeps it alive: cancelling here would take the payment path away from an
    // order the buyer can still complete. The sibling's own abandonment
    // cancels it, or the sweep below does.
    if (order?.paymentIntentId) {
      const pendingSiblings = await countPendingSiblings(deps, order.sessionId);
      if (pendingSiblings > 0) {
        deps.logger.info(
          `[order-lifecycle] Kept payment intent ${order.paymentIntentId} of abandoned order ${orderId}: ${pendingSiblings} order(s) of session ${order.sessionId ?? "none"} are still pending.`,
        );
      } else {
        try {
          await deps.stripe.paymentIntents.cancel(order.paymentIntentId);
        } catch (cancelError) {
          // A cancel that fails because the intent has already succeeded is
          // money landing on the order this run just abandoned. It used to be
          // logged and left to a webhook that may never arrive; the order is
          // routed into the same grace-and-refund path the sweep uses instead.
          let charged = false;
          try {
            const intent = await deps.stripe.paymentIntents.retrieve(order.paymentIntentId);
            charged = intent?.status === 'succeeded';
          } catch (lookError) {
            deps.logger.warning(
              `[order-lifecycle] Could not check payment intent ${order.paymentIntentId} of abandoned order ${orderId} after its cancel failed: ${lookError}`,
            );
          }
          if (charged) {
            await queueLostWebhookRefund(
              deps.prisma as any,
              { id: orderId, paymentIntentId: order.paymentIntentId },
              deps.logger,
            );
          }
          deps.logger.warning(
            `[order-lifecycle] Could not cancel payment intent ${order.paymentIntentId} of abandoned order ${orderId}: ${cancelError}`,
          );
        }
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

// One page of orders that may need a look: the ones never tried first, then
// the ones tried longest ago. Written as two queries rather than one sort on a
// nullable field, because where a missing value sorts against a date is the
// database's rule and not ours. If it ever put the never-tried rows last, the
// orders nobody has looked at would sit behind the ones already skipped, which
// is the starvation this rotation exists to stop. Stating the two groups makes
// the order ours.
const SWEEP_PAGE = 50;
// The reconciliation stamp means "a person is deciding": nothing automatic should
// take the order out of their hands. It was a lock on completion only, because
// claimableOrderWhere honours it and nothing else did - so the lost-webhook sweep
// cancelled and refunded an order an admin had just re-sourced. Both sweeps and
// both of their claims exclude a stamped order now, which is the whole of the
// sweeps' lock: the page filters keep a stamped row out of the automatic set, and
// the claims keep it out of it when a stamp lands between the page read and the
// write. Not the whole of the lock: the two replaced-session claims in
// controllers/order/payment.ts still move a stamped order (row 242), and
// cleanupAbandonedOrders below reaches one only through the intent pointer it
// deliberately preserves. Through unset(), because the column is optional and an
// order that never carried a stamp has it absent, not null.
const notAwaitingReconciliation = () => unset('needsReconciliationAt');

const sweepPage = async (
  where: Record<string, any>,
  select: Record<string, any>,
  tiebreak: 'checkoutExpiresAt' | 'updatedAt',
): Promise<any[]> => {
  // The caller's own AND arms are kept: spreading `where` over a fresh AND used
  // to drop them, so a filter written as AND would have silently vanished here.
  const { AND, ...rest } = where;
  const extra = AND === undefined ? [] : Array.isArray(AND) ? AND : [AND];
  const neverTried = await prisma.orders.findMany({
    where: { ...rest, AND: [unset('sweepAttemptedAt'), ...extra] },
    select,
    orderBy: { [tiebreak]: 'asc' },
    take: SWEEP_PAGE,
  } as any);
  if (neverTried.length >= SWEEP_PAGE) return neverTried;
  const tried = await prisma.orders.findMany({
    where: {
      ...rest,
      sweepAttemptedAt: { isSet: true },
      ...(extra.length > 0 ? { AND: extra } : {}),
    },
    select,
    orderBy: [{ sweepAttemptedAt: 'asc' }, { [tiebreak]: 'asc' }],
    take: SWEEP_PAGE - neverTried.length,
  } as any);
  return [...neverTried, ...tried];
};

// How long a charged order waits for its webhook before the sweep stops
// trusting that it will arrive. Stripe retries a failed delivery for up to
// three days, but the first attempt lands within seconds of the charge; an hour
// is four sweeps, long enough for a retry to land and short enough that the
// buyer hears about the refund the same day.
const PAID_INTENT_GRACE_MS = 60 * 60 * 1000;

// A charged order whose succeeded webhook has not arrived.
//
// The first sighting stamps the order and does nothing else: while a webhook may
// still land it is the right owner, and it reopens an abandoned order and
// completes it. After the grace period the order is claimed out of "abandoned"
// in one compare-and-set and queued for the refund job.
//
// The status is the lock in both directions. The webhook claims with status in
// [pending_payment, abandoned]; this claims with status "abandoned". Whichever
// write lands first owns the order and the other finds its filter no longer
// matches, so a webhook that arrives after this one wins completes nothing, and
// the refund job settles the refund that is already queued.
//
// Returns true only when it queued the refund, so the caller knows it does not
// have to stamp the order again.
export const queueLostWebhookRefund = async (
  db: any,
  order: { id: string; paymentIntentId?: string | null; paidIntentSeenAt?: Date | null },
  logger: { info: (message: string) => void; warning: (message: string) => void; error: (message: string) => void },
): Promise<boolean> => {
  const seenAt = order.paidIntentSeenAt ?? null;
  if (!seenAt) {
    // Stamped once, on the first sighting: the grace is measured from when this
    // order was first seen charged, never from the latest look.
    await db.orders.updateMany({
      // unset(), not a bare null: an order that never carried the stamp has the
      // field absent, and a null filter would match nothing and stamp nothing.
      where: {
        id: order.id,
        status: 'abandoned',
        AND: [unset('paidIntentSeenAt'), notAwaitingReconciliation()],
      },
      data: { paidIntentSeenAt: new Date() },
    });
    return false;
  }
  if (Date.now() - new Date(seenAt).getTime() < PAID_INTENT_GRACE_MS) return false;

  const claimed = await db.orders.updateMany({
    // The claim carries the arm as well as the page: a stamp written during the
    // grace period must still stop this cancel.
    where: { id: order.id, status: 'abandoned', AND: [notAwaitingReconciliation()] },
    data: {
      status: 'Cancelled',
      refundStatus: 'pending',
      updatedAt: new Date(),
      refundNote: `Payment ${order.paymentIntentId ?? 'on this order'} succeeded but its webhook never arrived, so the sweep cancelled the order and queued its refund.`,
    },
  });
  if (claimed.count !== 1) return false;
  logger.warning(
    `[order-lifecycle] Order ${order.id} was charged (${order.paymentIntentId}) and no webhook arrived within the grace period; cancelled it and queued the refund.`,
  );
  return true;
};

export const sweepAbandonedOrders = async () => {
  // Stamp the order as looked at, so the next run's page starts past it. A skip
  // writes nothing else, and an unordered or never-changing sort key lets the
  // same unprocessable rows hold the page of fifty every run.
  //
  // A stamp that fails must not take the run with it: the order was still
  // skipped correctly, the page still moves on the other rows, and the next run
  // tries this stamp again. Throwing here would abort the sweep over a write
  // that only decides who gets looked at first.
  const markSweepAttempt = async (orderId: string) => {
    try {
      await prisma.orders.updateMany({
        where: { id: orderId },
        data: { sweepAttemptedAt: new Date() },
      });
    } catch (stampError) {
      logger.warning(`[order-lifecycle] Could not stamp order ${orderId} as looked at; the next run tries again: ${stampError}`);
    }
  };
  try {
    if (!(await acquireCronLock('order-mark-abandoned', 10 * 60 * 1000))) return { skipped: true as const };
    const cutoff = new Date(Date.now() - ABANDONMENT_THRESHOLD_MS);

    // A claim whose session vanished from Redis before any path released it -
    // a crashed checkout, a dropped tab, a Redis eviction - would keep a use
    // held for its whole window. Its own expiry is what clears it, swept here so
    // the allowance comes back without waiting for the next run that happens to
    // touch that session.
    try {
      const sweptClaims = await sweepExpiredCouponClaims({ prisma });
      if (sweptClaims > 0) {
        logger.info(`[order-lifecycle] Released ${sweptClaims} expired coupon claim(s).`);
      }
    } catch (claimError) {
      logger.warning(`[order-lifecycle] Could not sweep expired coupon claims this run: ${claimError}`);
    }

    const candidates = await sweepPage(
      {
        status: 'pending_payment',
        AND: [notAwaitingReconciliation()],
        OR: [
          { checkoutExpiresAt: { lt: new Date() } },
          // Orders written before the sliding window existed carry no expiry.
          { AND: [unset('checkoutExpiresAt')], createdAt: { lt: cutoff } },
        ],
      },
      {
        id: true,
        paymentIntentId: true,
        sessionId: true,
        checkoutExpiresAt: true,
        items: { select: { productId: true, quantity: true } },
      },
      // Most stale first: a batch of fifty is a page, and the head of an
      // unordered one is whatever Mongo feels like returning. An order that
      // cannot be processed would otherwise sit in that page forever and
      // starve every order behind it.
      'checkoutExpiresAt',
    );

    const abandonIds: string[] = [];
    for (const order of candidates) {
      if (order.paymentIntentId) {
        try {
          const intent = await stripe.paymentIntents.retrieve(order.paymentIntentId);
          if (LIVE_INTENT_STATUSES.has(intent.status)) {
            logger.warning(`[order-lifecycle] Not abandoning order ${order.id} (session ${order.sessionId}): its payment intent is ${intent.status}. The webhook completes these orders.`);
            // Leave a trace so this order drops to the back of the page. A skip
            // writes nothing otherwise, so its sort key never moves and it
            // would hold the head of the fifty every run.
            await markSweepAttempt(order.id);
            continue;
          }
          if (intent.status === 'requires_action') {
            // The buyer may be answering a 3-D Secure challenge right now, so
            // closing the order and cancelling the intent under them would lose
            // a payment they are in the middle of making. The checkout window
            // plus the same grace period the intent sweep uses is the deadline:
            // after it, this is an order nobody came back to, and leaving it
            // pending would hold its stock until the intent status changed on
            // its own, which for an abandoned challenge it may never do.
            const challengeUntil = (order.checkoutExpiresAt?.getTime() ?? 0) + CHALLENGE_GRACE_MS;
            if (Date.now() < challengeUntil) {
              logger.warning(`[order-lifecycle] Not abandoning order ${order.id} (session ${order.sessionId}): its payment intent is ${intent.status}, still inside the challenge grace period.`);
              await markSweepAttempt(order.id);
              continue;
            }
          }
        } catch (checkError) {
          // Stripe unreachable: leave the order for the next run rather than
          // abandoning a checkout that may already be paid.
          logger.error(`[order-lifecycle] Could not check payment intent for order ${order.id}; skipping this run: ${checkError}`);
          await markSweepAttempt(order.id);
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
    // The order that was looked at longest ago goes first, so an intent that
    // cannot be settled yet (money already moving) does not hold the head of
    // the page forever.
    const staleIntentOrders = await sweepPage(
      {
        status: 'abandoned',
        paymentIntentId: { not: null },
        AND: [notAwaitingReconciliation()],
      },
      { id: true, paymentIntentId: true, sessionId: true, checkoutExpiresAt: true, paidIntentSeenAt: true },
      'updatedAt',
    );
    for (const stale of staleIntentOrders) {
      if (!stale.paymentIntentId) continue;
      try {
        const intent = await stripe.paymentIntents.retrieve(stale.paymentIntentId);
        if (LIVE_INTENT_STATUSES.has(intent.status)) {
          // Money is moving or moved. While a webhook may still arrive, this
          // order is the webhook's: it reopens an abandoned order and completes
          // it, so the reference is left alone. A webhook that never arrives is
          // the case nothing else covers, so a success is watched from its first
          // sighting and, once the grace period is up, claimed out of
          // "abandoned" and queued for the refund job.
          if (intent.status === 'succeeded') {
            if (await queueLostWebhookRefund(prisma, stale, logger)) continue;
          }
          await markSweepAttempt(stale.id);
          continue;
        }
        // A sibling of this order may still be pending: they share the intent,
        // so it stays alive until the last of them is abandoned.
        if ((await countPendingSiblings({ prisma, logger }, stale.sessionId)) > 0) {
          await markSweepAttempt(stale.id);
          continue;
        }
        if (intent.status === 'requires_action') {
          // A challenge the buyer may still be answering. It gets the checkout
          // window plus a grace period; after that it is treated like any other
          // open intent, so an abandoned challenge cannot hold the sweep.
          const challengeUntil =
            (stale.checkoutExpiresAt?.getTime() ?? 0) + CHALLENGE_GRACE_MS;
          if (Date.now() < challengeUntil) {
            await markSweepAttempt(stale.id);
            continue;
          }
        }
        if (intent.status !== 'canceled') {
          await stripe.paymentIntents.cancel(stale.paymentIntentId);
          logger.info(`[order-lifecycle] Cancelled lingering payment intent ${stale.paymentIntentId} of abandoned order ${stale.id}`);
        }
        await prisma.orders.updateMany({
          // The intent pointer is the money trail a person reconciling the order
          // needs, and the cleanup skips only orders that still carry one: a stamp
          // that landed after the page read must survive this write too.
          where: { id: stale.id, status: 'abandoned', AND: [notAwaitingReconciliation()] },
          data: { paymentIntentId: null },
        });
      } catch (sweepError) {
        logger.warning(`[order-lifecycle] Could not settle payment intent ${stale.paymentIntentId} of abandoned order ${stale.id}; next run retries: ${sweepError}`);
        await markSweepAttempt(stale.id);
      }
    }

    return { details: { abandoned: abandonedCount } };
  } catch (error) {
    logger.error(`[order-lifecycle] markAbandonedJob failed: ${error}`);
    throw error;
  }
};

const markAbandonedJob = scheduleJob('order-mark-abandoned', '*/15 * * * *', trackedRun('order_mark_abandoned', sweepAbandonedOrders));

// ─── Job 2: Send recovery emails for abandoned orders ────────────────────────
// Runs every 30 minutes. Finds abandoned orders where no recovery email has been
// sent yet and the order has been abandoned for at least 1 hour.
// Fetches product details for the email template, sends the email, marks sentAt.
const sendRecoveryEmailsJob = scheduleJob('order-recovery-emails', '*/30 * * * *', trackedRun('order_recovery_emails', async () => {
  try {
    if (!(await acquireCronLock('order-recovery-emails', 25 * 60 * 1000))) return { skipped: true as const };
    const cutoff = new Date(Date.now() - RECOVERY_EMAIL_DELAY_MS);

    const abandonedOrders = await prisma.orders.findMany({
      // Bounded and age-ordered: the order abandoned longest ago leads the page,
      // and one whose email is stamped leaves the filter. The page, the cap and
      // the backoff live in utils/recovery-email-filters.ts.
      ...recoveryEmailPage(cutoff),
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

        // Its own record of the attempt: an order whose last send failed waits out
        // its backoff, and one that has used every attempt is not tried again.
        const attempts = Number((order as any).recoveryEmailAttempts ?? 0);
        const lastAttempt = (order as any).recoveryEmailLastAttemptAt
          ? new Date((order as any).recoveryEmailLastAttemptAt).getTime()
          : 0;
        if (attempts >= RECOVERY_EMAIL_MAX_ATTEMPTS) continue;
        if (lastAttempt && Date.now() - lastAttempt < recoveryEmailBackoffMs(attempts)) continue;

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
          // looking at it, without claiming an email we did not send. The count
          // is read because the two outcomes are different: a row this run
          // marked is one the next run skips, and a row another run already
          // marked is one it skips anyway - and a mark that failed leaves the
          // order in front of the next run, which is where the duplicate comes
          // from.
          const markedHandled = await prisma.orders
            .updateMany({
              where: { id: order.id, AND: [unset('recoveryEmailSentAt')] },
              data: { recoveryEmailSentAt: new Date() },
            })
            .catch((markError: any) => {
              logger.error(
                `[order-lifecycle] Could not mark order ${order.id} as handled after the cart reminder already went out; the next run may email the same cart again: ${markError}`,
              );
              return null;
            });
          if (markedHandled?.count === 1) {
            logger.info(`[order-lifecycle] Skipped recovery email for order ${order.id}: the cart reminder already went out, and the order is marked so no later run looks at it again.`);
          } else if (markedHandled?.count === 0) {
            logger.info(`[order-lifecycle] Skipped recovery email for order ${order.id}: the cart reminder already went out and another run had already marked the order handled.`);
          }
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

        // Count the attempt before the send, not after it. sendEmail reports a
        // delivery failure by returning false, so without this the same order came
        // back on every run forever; and because the claim carries the count this
        // run read, a second copy of the run cannot send the same email.
        const claimedAttempt = await prisma.orders.updateMany({
          where: recoveryEmailClaimWhere(order.id, attempts),
          data: {
            recoveryEmailAttempts: attempts + 1,
            recoveryEmailLastAttemptAt: new Date(),
          },
        });
        if (claimedAttempt.count !== 1) continue;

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
          logger.error(
            `[order-lifecycle] Recovery email for order ${order.id} was not sent (attempt ${attempts + 1} of ${RECOVERY_EMAIL_MAX_ATTEMPTS}); ${attempts + 1 >= RECOVERY_EMAIL_MAX_ATTEMPTS ? 'the sweep has used every attempt and will not try again' : 'the next run tries again once its backoff has passed'}.`,
          );
          continue;
        }

        // The email is out; the stamp is what stops a second one, so whether it
        // landed is read rather than assumed. An update that matches no row
        // throws, and a send whose stamp was lost puts the same cart in front of
        // the next run.
        const stamped = await prisma.orders
          .updateMany({
            where: { id: order.id },
            data: { recoveryEmailSentAt: new Date() },
          })
          .catch((stampError: any) => {
            logger.error(
              `[order-lifecycle] Recovery email for order ${order.id} was sent but could not be stamped, so the next run may email the same cart again: ${stampError}`,
            );
            return null;
          });
        if (stamped && stamped.count === 0) {
          // Nothing was stamped because the order is gone. The email went to a
          // buyer whose order no longer exists, and no later run can repeat it.
          logger.info(
            `[order-lifecycle] Recovery email for order ${order.id} was sent, but the order no longer exists, so there was nothing to stamp.`,
          );
        }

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

export const confirmDeliveredReceiptsJob = scheduleJob('order-confirm-delivered', '17 * * * *', trackedRun('order_confirm_delivered', async () => {
  try {
    if (!(await acquireCronLock('order-confirm-delivered', 50 * 60 * 1000))) return { skipped: true as const };
    const candidates = await prisma.orders.findMany({
      // Age-ordered page: the oldest delivery first, so an order at day eight
      // cannot sit behind a hundred newer ones that need nothing yet. The query
      // and the reason it is ordered live in utils/receipt-reminder-filters.ts.
      ...receiptSweepQuery(),
      select: {
        id: true,
        userId: true,
        deliveredAt: true,
        deliveryConfirmReminderSentAt: true,
      },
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
              // ever being asked. The count says which of the two happened: a
              // rollback that matched no row has nothing to roll back (the
              // auto-confirm only claims a Pending order, so a row that is no
              // longer Pending will not be confirmed unasked), and a rollback
              // that failed leaves the stamp in place and needs a person.
              const rolledBack = await prisma.orders
                .updateMany({
                  where: { id: order.id, status: 'Pending' },
                  data: { deliveryConfirmReminderSentAt: null },
                })
                .catch((rollbackError: any) => {
                  logger.error(
                    `[order-lifecycle] Receipt reminder for COD order ${order.id} failed and its stamp could not be rolled back; the buyer may be auto-confirmed at day 7 without being asked: ${rollbackError}`,
                  );
                  return null;
                });
              if (rolledBack && rolledBack.count === 0) {
                logger.info(
                  `[order-lifecycle] Receipt reminder for COD order ${order.id} failed; the order is no longer Pending, so the day-7 auto-confirm will not reach it and there is nothing to roll back.`,
                );
              }
              if (!rolledBack) {
                await alertReceiptReminderLost(order.id);
              }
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
// How long to wait after each attempt before the next one, counted from the
// later of the last attempt and the cancellation. The first retry needs no wait
// of its own: the sweep only looks at orders cancelled REFUND_CHECK_DELAY_MS
// ago. After the last value the order waits for the 24h manual cutoff.
const REFUND_RETRY_BACKOFF_MS = [0, 30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000];

// A refund job that dies every run is invisible in a log nobody reads, and a
// stale Prisma client (a field the generated client does not know) fails every
// run and silently stops refund reconciliation. The admin is told, once an
// hour while it keeps failing.
export const REFUND_JOB_ALERT_TITLE = 'Refund reconciliation job needs attention';

export const alertRefundJobFailure = async (message: string) => {
  try {
    const adminUser = await adminRecipient(logger);
    if (!adminUser) {
      // adminRecipient logged that there is no admin account. What that costs
      // here is the whole alert: the failure it reports is now only in a log
      // nobody reads, which is the thing this alert exists to stop.
      logger.warning(
        `[order-lifecycle] ${REFUND_JOB_ALERT_TITLE} was not written: no admin account exists to receive it.`,
      );
      return;
    }
    const alreadyTold = await prisma.notifications.findFirst({
      where: {
        receiverId: adminUser.id,
        title: REFUND_JOB_ALERT_TITLE,
        createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (alreadyTold) return;
    await prisma.notifications.create({
      data: {
        title: REFUND_JOB_ALERT_TITLE,
        message,
        creatorId: adminUser.id,
        receiverId: adminUser.id,
        redirect_link: `/dashboard/orders`,
      },
    });
    logger.info(`[order-lifecycle] Told admin ${adminUser.id}: ${REFUND_JOB_ALERT_TITLE}.`);
  } catch (notifyError) {
    logger.error(`[order-lifecycle] Could not alert the admin about the refund job: ${notifyError}`);
  }
};

// The receipt reminder is stamped before it is sent, and its stamp is put back
// when the notification fails. If that rollback cannot be written the stamp
// stays: no later run sends the reminder, and at day 7 the order is confirmed
// without the buyer ever being asked. Nothing in the sweep can repair that - the
// row no longer says a reminder is owed - so a person has to ask the buyer.
export const RECEIPT_REMINDER_LOST_TITLE = 'A delivery confirmation was never asked for';

export const alertReceiptReminderLost = async (orderId: string) => {
  try {
    const adminUser = await adminRecipient(logger);
    if (!adminUser) {
      logger.error(
        `[order-lifecycle] Order ${orderId}: its receipt reminder never reached the buyer and its stamp could not be rolled back, and no admin account exists to tell. It will be confirmed automatically at day 7.`,
      );
      return;
    }
    await prisma.notifications.create({
      data: {
        title: RECEIPT_REMINDER_LOST_TITLE,
        message: `Order ${orderId} was delivered, but the message asking the buyer whether it arrived was never sent and the order no longer looks like it owes one. At day 7 it is marked received automatically. Ask the buyer yourself before then.`,
        creatorId: adminUser.id,
        receiverId: adminUser.id,
        redirect_link: `/dashboard/orders`,
      },
    });
    logger.info(`[order-lifecycle] Told admin ${adminUser.id} that order ${orderId} will be auto-confirmed without the buyer being asked.`);
  } catch (notifyError) {
    logger.error(`[order-lifecycle] Could not alert the admin about the lost receipt reminder for order ${orderId}: ${notifyError}`);
  }
};

export type PendingRefundOrder = {
  id: string;
  userId?: string | null;
  paymentMethod: string | null;
  paymentIntentId: string | null;
  total: number;
  updatedAt: Date;
  refundAttempts?: number | null;
  refundLastAttemptAt?: Date | null;
  // What is already recorded against the order, and the last thing the provider
  // said. Both are read by the sweep and written back into the queue row.
  refundedMinor?: number | null;
  refundNote?: string | null;
  refundOwedMinor?: number | null;
};

export type SettleRefundDeps = {
  prisma: any;
  refundAlreadyIssued: (order: {
    id?: string;
    paymentMethod: string | null;
    paymentIntentId: string | null;
    total?: number;
  }) => Promise<RefundIssuedAnswer>;
  // The second question, asked only when the first one says a refund is live:
  // has the provider actually paid it out? "live" counts a refund that is still
  // moving, which is not money the buyer has back.
  refundStateAtProvider: (order: {
    id?: string;
    paymentMethod: string | null;
    paymentIntentId: string | null;
    total?: number;
  }) => Promise<RefundProviderState>;
  processRefund: (order: {
    id: string;
    paymentMethod: string | null;
    paymentIntentId: string | null;
    total: number;
  }) => Promise<{ refunded: boolean; pending?: boolean; message: string }>;
  // warning is optional: a caller that passes a two-method logger keeps working,
  // and the line it would carry (an alert with no admin to send it to) is the
  // one this job must not lose.
  logger: {
    info: (message: string) => void;
    warning?: (message: string) => void;
    error: (message: string) => void;
  };
  now?: number;
};

/**
 * Settles one cancelled order whose refund is still "pending".
 *
 * A refund that fails at the cancel time used to be confirmed once and then
 * left: the buyer was told it "will be settled shortly" while nothing retried,
 * and a day later the order was quietly flipped to "manual" with a single
 * admin notice. Now a definite "no refund at the provider" is retried with
 * backoff, the buyer is told the truth at every state, and the seller and
 * admin notices stay.
 *
 * Only a definite "no refund" is retried. When the provider answers something
 * that is not this order's to act on - a partial refund of its share, or refunds
 * that cannot be attributed to it - a retry could pay the buyer twice, so it
 * waits for a person. When the provider could not be read at all, nothing is
 * decided in either direction: no attempt is counted, nobody is told, and the
 * next sweep asks again, because an outage says nothing about the money.
 */
export const settlePendingRefund = async (
  order: PendingRefundOrder,
  deps: SettleRefundDeps,
): Promise<{ state: SettleState }> => {
  const now = deps.now ?? Date.now();
  const db = deps.prisma;
  const attempts = order.refundAttempts ?? 0;
  // What a person would still have to send: the order total less whatever has
  // already gone back. refundedMinor alone cannot say it, because every commit
  // writes the whole total there as a reservation.
  // A recorded owed amount is the answer. Without one the owed amount is the
  // whole order: every path that commits a refund writes the whole total into
  // refundedMinor as a reservation, not as money that went out, so subtracting it
  // read zero on exactly the rows that owe everything - and the job then flipped
  // them to manual with owed 0.
  const recordedOwed = Math.round(Number(order.refundOwedMinor ?? 0));
  const owedMinor = recordedOwed > 0 ? recordedOwed : orderTotalMinor(order.total);

  // The buyer is told about a refund state, never about finished strings: a
  // branch cannot reach them with wording of its own, so a third copy cannot
  // appear here.
  const notifyBuyer = async (state: BuyerRefundState) => {
    if (!order.userId) return;
    const { title, message } = buyerRefundCopy[state]({ orderId: order.id });
    try {
      await db.notifications.create({
        data: {
          title,
          message,
          creatorId: order.userId,
          receiverId: order.userId,
          redirect_link: `/order/${order.id}`,
        },
      });
    } catch (notifyError) {
      deps.logger.error(
        `[order-lifecycle] Could not notify the buyer of order ${order.id} about its refund: ${notifyError}`,
      );
    }
  };

  // A manual refund is invisible otherwise: the sweep only scans "pending", so
  // an order that lands in "manual" sits in the queue with nobody told. Both
  // branches that put an order there call this, because the buyer's message
  // says the team has been told and that has to be true of every branch.
  const notifyAdminRefundNeedsManual = async (message: string) => {
    try {
      // Through the injected client: this job's prisma is a dependency, and the
      // recipient has to be resolved against the same one it writes with.
      const adminUser = await adminRecipient(deps.logger, db);
      if (!adminUser) {
        deps.logger.warning?.(
          `[order-lifecycle] Order ${order.id}: its refund needs manual settling, but no admin account exists to tell. Nothing was written, and the buyer was told the team has been told.`,
        );
        return;
      }
      await db.notifications.create({
        data: {
          title: 'Cancelled order refund needs manual settling',
          message,
          creatorId: adminUser.id,
          receiverId: adminUser.id,
          redirect_link: `/dashboard/orders`,
        },
      });
      deps.logger.info(`[order-lifecycle] Order ${order.id}: told admin ${adminUser.id} that its refund needs manual settling.`);
    } catch (notifyError) {
      deps.logger.error(
        `[order-lifecycle] Failed to notify admin about unsettled refund for order ${order.id}: ${notifyError}`,
      );
    }
  };

  // Count the attempt before the provider is called: a crash mid-call then
  // moves the next attempt back instead of retrying on every run. The claim is
  // conditional on the attempt count and the pending status, so two runners
  // cannot both act on the same order.
  const claimAttempt = async () => {
    const claimed = await db.orders.updateMany({
      where: {
        id: order.id,
        refundStatus: 'pending',
        ...(attempts === 0
          ? { AND: [unset('refundAttempts'), unset('refundLastAttemptAt')] }
          : { refundAttempts: attempts }),
      },
      data: { refundAttempts: attempts + 1, refundLastAttemptAt: new Date(now) },
    });
    return claimed.count === 1;
  };

  // 1. Has the money already moved?
  //
  // A throw here is not an answer either: the check itself failed, which is the
  // same fact as the provider being unreadable and is handled the same way.
  let answer: RefundIssuedAnswer = 'provider-unreadable';
  try {
    answer = await deps.refundAlreadyIssued({
      id: order.id,
      paymentMethod: order.paymentMethod,
      paymentIntentId: order.paymentIntentId,
      total: order.total,
    });
  } catch {
    answer = 'provider-unreadable';
  }

  // "issued" answers "is a refund live", which counts one the provider is still
  // moving. Whether the money is back is a second question, and only the second
  // one may close the order: writing "refunded" on a pending or requires_action
  // refund told the buyer their money was returned, took the row out of this
  // sweep, and left nothing watching a refund that can still fail.
  let paidOut: RefundProviderState = 'unknown';
  if (answer === 'issued') {
    try {
      paidOut = await deps.refundStateAtProvider({
        id: order.id,
        paymentMethod: order.paymentMethod,
        paymentIntentId: order.paymentIntentId,
        total: order.total,
      });
    } catch {
      /* unknown: nothing is written on a guess */
    }
  }

  if (answer === 'issued' && paidOut === 'succeeded') {
    // The money did move; only the status write was lost.
    const marked = await db.orders.updateMany({
      where: { id: order.id, refundStatus: 'pending' },
      data: { refundStatus: 'refunded', refundedMinor: orderTotalMinor(order.total) },
    });
    deps.logger.info(`[order-lifecycle] Reconciled refund for order ${order.id}: refunded at the provider.`);
    if (marked.count === 1) {
      // The buyer was told we would say when it clears, so say it. Only the run
      // that actually flips the order writes, so this lands once.
      await notifyBuyer('refunded');
    }
    return { state: 'refunded' };
  }

  if (answer === 'issued') {
    // A refund is live at the provider but the order is not closed on it. The
    // row keeps its "pending" status so the sweep looks again, and the hand-over
    // below still takes it once a day has passed.
    //
    // "We looked and it is in flight" and "we could not look" are different
    // facts, and only the first one says anything about the money: a single
    // message covering both sends whoever reads it during an incident after the
    // wrong thing.
    if (paidOut === 'inflight') {
      deps.logger.info(
        `[order-lifecycle] Order ${order.id} has a refund the provider has accepted but not paid out yet (in flight); leaving refundStatus "pending".`,
      );
    } else if (paidOut === 'none') {
      deps.logger.info(
        `[order-lifecycle] Order ${order.id} had a live refund when the recovery check ran, but the provider no longer shows one; leaving refundStatus "pending" for the next sweep.`,
      );
    } else {
      deps.logger.error(
        `[order-lifecycle] Order ${order.id} has a refund live at the provider, but the provider could not say whether it has paid it out; nothing is written and refundStatus stays "pending".`,
      );
    }
  }

  // 2. Over a day with no confirmed refund: this is a person-with-keys job now.
  // "manual" is the dedupe marker, so the admin and the buyer are told once.
  if (order.updatedAt.getTime() < now - REFUND_MANUAL_AFTER_MS) {
    const marked = await db.orders.updateMany({
      where: { id: order.id, refundStatus: 'pending' },
      // A person owes this money, so the order records the amount committed: a
      // case must not decide the same total again on top of it.
      data: {
        refundStatus: 'manual',
        refundedMinor: orderTotalMinor(order.total),
        // Why the queue row exists, written with the status that puts it there.
        refundOwedMinor: owedMinor,
        // The provider's own last words when there are any: a queue row with a
        // blank reason is worse than no queue.
        refundNote: order.refundNote
          ? `The refund could not be confirmed for more than a day. ${order.refundNote}`
          : 'The refund could not be confirmed with the payment provider for more than a day, so a person has to settle it.',
      },
    });
    if (marked.count !== 1) return { state: 'skipped' };

    deps.logger.error(
      `[order-lifecycle] Order ${order.id} is Cancelled but its refund could not be confirmed for more than a day; marked refundStatus "manual".`,
    );
    await notifyAdminRefundNeedsManual(
      `Order ${order.id} was cancelled more than a day ago, but no refund could be confirmed at the payment provider. Check Stripe and settle the refund manually.`,
    );
    await notifyBuyer('manual');
    return { state: 'manual' };
  }

  // A live refund is never issued again, and nothing is written for it here: the
  // sweep looks again on its next run.
  if (answer === 'issued') return { state: 'pending' };

  // 3. The provider could not be asked. That is not a fact about the refund, and
  // treating it as one is what this answer exists to stop: an outage used to
  // count an attempt against the order and tell the buyer the refund could not be
  // confirmed. Nothing is counted and nobody is told; the next sweep asks again,
  // and the day-long hand-over above still takes the row if the outage outlasts it.
  if (answer === 'provider-unreadable') {
    deps.logger.warning?.(
      `[order-lifecycle] Order ${order.id} is Cancelled with a pending refund, but the payment provider could not be read; nothing was decided, no attempt was counted, and the next sweep asks again.`,
    );
    return { state: 'pending' };
  }

  // 4. The provider answered, and the answer is not this order's to act on: a
  // partial refund of its share, live refunds that cannot be attributed to it,
  // or no card provider at all. Issuing anything here is how a buyer got paid
  // twice, so the order waits for a person. The buyer is told once, on the first
  // look, instead of being left in silence.
  if (answer === 'partial' || answer === 'unattributable' || answer === 'no-provider') {
    if (attempts > 0 || !(await claimAttempt())) return { state: 'pending' };
    deps.logger.error(
      `[order-lifecycle] Order ${order.id} is Cancelled with a pending refund the provider's answer cannot settle (${answer}); nothing is retried, a person settles it if it is not clear within 24h.`,
    );
    await notifyBuyer('pending');
    return { state: 'pending' };
  }

  // 5. The provider definitely has no refund for this order: retry it, spaced
  // out. The provider call keeps its own idempotency key, so a retry can only
  // return the same refund.
  if (answer !== 'not-issued') {
    // Unreachable while every answer above is classified, and a compile error the
    // day one is added: an answer nobody handled must never fall through to a
    // refund attempt.
    const unhandled: never = answer;
    deps.logger.error(
      `[order-lifecycle] Order ${order.id}: unhandled refund answer ${String(unhandled)}; nothing was written and no refund was issued.`,
    );
    return { state: 'pending' };
  }
  const backoff = REFUND_RETRY_BACKOFF_MS[attempts];
  const lastLook = Math.max(order.refundLastAttemptAt?.getTime() ?? 0, order.updatedAt.getTime());
  if (backoff === undefined || now - lastLook < backoff) return { state: 'pending' };
  if (!(await claimAttempt())) return { state: 'skipped' };

  try {
    const result = await deps.processRefund({
      id: order.id,
      paymentMethod: order.paymentMethod,
      paymentIntentId: order.paymentIntentId,
      total: order.total,
    });
    // The provider took the refund but has not settled it. That is not a
    // failure and not a person's job: the status stays "pending" so the next
    // sweep looks again, and refundAlreadyIssued sees the live refund at the
    // provider. Writing "manual" here stopped the job watching a refund that
    // was already on its way and told the buyer a person had taken it over.
    if (result.pending) {
      deps.logger.info(
        `[order-lifecycle] Retried the refund for order ${order.id}: accepted by the provider, still pending.`,
      );
      return { state: 'pending' };
    }

    if (result.refunded) {
      const recorded = await db.orders.updateMany({
        where: { id: order.id, refundStatus: 'pending' },
        // The order records how much of it was refunded, the same field a case
        // decision caps itself at. A settled refund that leaves it out would let
        // a later decision pay the order's whole total again.
        data: { refundStatus: 'refunded', refundedMinor: orderTotalMinor(order.total) },
      });
      // The money moved at the provider; whether this run is the one that records
      // it is a separate question, and this write is the answer to it. Another
      // writer moved the order off "pending" between the read and this write, so
      // nothing here wrote refundedMinor - and a later decision could still pay
      // the order's whole total again. Telling the buyer "refunded" then
      // describes a record that does not exist, and the next sweep will not look
      // again because the row is no longer pending. Whoever moved it owns the
      // order now, so this run reports a skip and says so instead of claiming a
      // refund it did not record.
      if (recorded.count !== 1) {
        deps.logger.error(
          `[order-lifecycle] The refund for order ${order.id} was issued at the provider, but the order was no longer "pending" when the refund was recorded, so refundedMinor was not written and the buyer was not told. The row that moved it owns it now; check that it records this refund before a case decides one.`,
        );
        return { state: 'skipped' };
      }
      deps.logger.info(`[order-lifecycle] Retried the refund for order ${order.id}: issued.`);
      await notifyBuyer('refunded');
      return { state: 'refunded' };
    }

    // Nothing to refund at the provider (no payment intent on record): a person
    // settles it, and the buyer is not told a refund is coming.
    const markedManual = await db.orders.updateMany({
      where: { id: order.id, refundStatus: 'pending' },
      // "manual" still commits the whole order to a refund: a person owes the
      // buyer that money, and a case must not decide it again on top.
      data: {
        refundStatus: 'manual',
        refundedMinor: orderTotalMinor(order.total),
        refundOwedMinor: owedMinor,
        refundNote: `The payment provider has nothing to refund for this order (${result.message}), so a person has to settle it.`,
      },
    });
    // The same guard the day-old branch uses: another writer may have moved the
    // order off "pending" in the window since it was read, and then this branch
    // has not decided anything - so it must not notify about a decision it did
    // not make.
    if (markedManual.count !== 1) return { state: 'skipped' };

    deps.logger.error(
      `[order-lifecycle] Order ${order.id} has nothing to refund at the provider (${result.message}); marked refundStatus "manual".`,
    );
    // The buyer is about to be told the team has been told: tell it.
    await notifyAdminRefundNeedsManual(
      `Order ${order.id} was cancelled and the payment provider has nothing to refund for it (${result.message}). Settle the refund manually.`,
    );
    await notifyBuyer('manual');
    return { state: 'manual' };
  } catch (error) {
    deps.logger.error(`[order-lifecycle] Retry of the refund for order ${order.id} failed: ${error}`);
    // The provider's answer is kept on the order, not only in the log: if this
    // order ends up with a person, the queue has to say what the provider said.
    // Whether that write landed is a separate question, and this write is the
    // answer to it. The sweep retries the whole settle step, so the note gets
    // attempted again next run - what a swallowed failure costs is not the
    // retry, it is the record: the order keeps its previous sentence and the
    // queue explains this failure with words from an earlier attempt, while
    // nothing anywhere says the explanation is missing.
    const failureNote = `The last refund attempt failed: ${String((error as any)?.message ?? error)}`;
    const noted = await db.orders
      .updateMany({
        where: { id: order.id, refundStatus: 'pending' },
        data: { refundNote: failureNote },
      })
      .catch((noteError: any) => {
        deps.logger.error(
          `[order-lifecycle] Order ${order.id}: the payment provider's last failure could not be recorded on the order, so the refund queue keeps its previous note ("${order.refundNote ?? 'no note'}"). The sentence that was lost: "${failureNote}". Write failed: ${noteError}`,
        );
        return null;
      });
    if (noted && noted.count !== 1) {
      // Another writer moved the order off "pending" between the read and this
      // write, so this run wrote no note and the row that moved it owns the
      // order now. No money moved and nothing is waiting on this run, so no
      // admin alert - but the lost sentence is still said out loud, because the
      // queue will show the previous note as if it were this attempt's.
      deps.logger.error(
        `[order-lifecycle] Order ${order.id}: the order was no longer "pending" when the provider's last failure was recorded, so refundNote was not written and the queue keeps its previous note ("${order.refundNote ?? 'no note'}"). The sentence that was lost: "${failureNote}". The row that moved it owns the order now.`,
      );
    }
    if (!noted) {
      await alertRefundJobFailure(
        `Order ${order.id}: the payment provider's last failure could not be recorded on the order, so the refund queue shows its older note. Provider said: ${failureNote}`,
      );
    }
    if (attempts === 0) {
      await notifyBuyer('pending');
    }
    return { state: 'pending' };
  }
};

export const reconcileRefundsJob = scheduleJob('order-reconcile-refunds', '*/30 * * * *', trackedRun('order_reconcile_refunds', async () => {
  try {
    if (!(await acquireCronLock('order-reconcile-refunds', 25 * 60 * 1000))) return { skipped: true as const };
    const checkAfter = new Date(Date.now() - REFUND_CHECK_DELAY_MS);

    const pendingRefunds = await prisma.orders.findMany({
      where: {
        status: 'Cancelled',
        refundStatus: 'pending',
        updatedAt: { lt: checkAfter },
        // A case that holds the money is the only path allowed to refund it.
        // A cancelled order cannot normally also have a case open - the case
        // route refuses a cancelled order and the cancel route refuses a frozen
        // one - but this job refunds unattended, so it skips a held order
        // instead of trusting the invariant.
        ...noCaseHoldsTheMoney(),
      },
      select: {
        id: true,
        userId: true,
        paymentMethod: true,
        paymentIntentId: true,
        // The order's share decides which refund on a shared intent is its own.
        total: true,
        updatedAt: true,
        refundAttempts: true,
        refundLastAttemptAt: true,
        // What is already recorded against the order, and the last thing the
        // provider said: the queue row's amount and reason are built from both.
        refundedMinor: true,
        refundNote: true,
        refundOwedMinor: true,
      },
      // Oldest first. An in-flight refund now stays pending across runs, so a
      // backlog can build, and take: 50 with no order would let the newest rows
      // keep the oldest ones out of the sweep forever.
      orderBy: { updatedAt: 'asc' },
      take: 50,
    });

    if (pendingRefunds.length === 0) return {};

    const { refundAlreadyIssued, refundStateAtProvider, processRefund } = require('../utils/processRefund');

    let failures = 0;
    let lastFailure = '';
    for (const order of pendingRefunds) {
      try {
        await settlePendingRefund(order, {
          prisma,
          refundAlreadyIssued,
          refundStateAtProvider,
          processRefund,
          logger,
        });
      } catch (orderError) {
        failures += 1;
        lastFailure = String(orderError);
        logger.error(`[order-lifecycle] Failed to reconcile refund for order ${order.id}: ${orderError}`);
      }
    }
    if (failures > 0) {
      await alertRefundJobFailure(
        `${failures} cancelled order(s) could not be checked for their refund in the last run, so their refunds are not being settled. Last error: ${lastFailure}`,
      );
    }
    return {};
  } catch (error) {
    logger.error(`[order-lifecycle] reconcileRefundsJob failed: ${error}`);
    await alertRefundJobFailure(`The refund reconciliation job failed: ${error}`);
    throw error;
  }
}));

// ─── Job 3: Clean up old abandoned orders ────────────────────────────────────
// Runs once daily at 3am. Soft-deletes abandoned orders older than 30 days
// to prevent DB bloat, while preserving the data for analytics via isDeleted flag.
//
// It is a soft delete, and that is the whole risk: the document survives for
// analytics, but every isDeleted-filtered read stops seeing it - including the
// refund and reconcile paths - so an order deleted here is out of the money
// system even though its rows are still on disk.
export const cleanupAbandonedOrders = async () => {
  try {
    if (!(await acquireCronLock('order-cleanup-abandoned', 23 * 60 * 60 * 1000))) return { skipped: true as const };
    const cutoff = new Date(Date.now() - CLEANUP_AGE_DAYS * 24 * 60 * 60 * 1000);

    const result = await prisma.orders.updateMany({
      where: {
        status: 'abandoned',
        createdAt: { lt: cutoff },
        isDeleted: false,
        // Only orders that carry no payment intent reference at all: the sweep
        // clears it once the intent is dead, and a charged order it queued for
        // a refund leaves this status entirely. This does not prove an intent
        // was settled, it proves there is no reference left that could still be
        // charged. Deleting a row that still carries one is how a lost webhook
        // became a lost record as well as lost money. Through unset(), because
        // an order that never had a reference - cash on delivery, or written
        // before the field existed - carries it absent rather than null.
        //
        // The cost, so it is not a surprise: an order whose intent never dies
        // keeps its reference and is never cleaned up. Row 184 surfaces it
        // in a daily admin digest after 48 hours instead of hiding the risk.
        //
        // This is also the only thing keeping a stamped order out of this
        // delete: the intent sweep deliberately leaves the reference on an
        // order a person is reconciling, and this filter then skips it. The
        // stamp is not read here on purpose - the pointer is the evidence that
        // the order still needs a look. Do not simplify the pointer away in
        // the sweep without giving this delete the stamp instead.
        AND: [unset("paymentIntentId")],
      },
      data: {
        isDeleted: true,
        deletedAt: new Date(),
      },
    });

    if (result.count > 0) {
      logger.info(`[order-lifecycle] Soft-deleted ${result.count} old abandoned orders`);
    }

    const unresolvedIntents = await reportUnresolvedIntents(prisma);
    return { details: { deleted: result.count, unresolvedIntents } };
  } catch (error) {
    logger.error(`[order-lifecycle] cleanupAbandonedOrdersJob failed: ${error}`);
    throw error;
  }
};

// The hour is a wall clock, so it says which one: the cart jobs pass "UTC" and
// this one used to inherit the container's timezone, which nothing in the repo
// pins (row 403).
const cleanupAbandonedOrdersJob = scheduleJob(
  'order-cleanup-abandoned',
  '0 3 * * *',
  trackedRun('order_cleanup_abandoned', cleanupAbandonedOrders),
  { timezone: 'UTC' },
);


// ─── Job 5: Take reviews off orders that stopped standing ────────────────────
// Runs every 15 minutes. A review counts only while its buyer's order is
// delivered and still stands; a cancellation, refund or chargeback has to take
// that review back out of the product's and the shop's rating. Orders change
// state in several places (webhooks, seller and buyer cancels, disputes, the
// refund reconciliation job), so this picks up whatever they wrote instead of
// every path having to remember to.
//
// The window it reads is one hour, but it no longer relies on its own cadence to
// cover the changes: it remembers where its last complete pass ended and reads
// from there when that is older than the window (utils/ratings-window.ts). An
// hour in which the job did not run used to be an hour of orders that never got
// their reviews taken back.
export interface RatingsRefreshDeps {
  prisma?: any;
  refresh?: (orderId: string) => Promise<void>;
  now?: () => Date;
  // The paging bounds, overridable so a test can reach the cap without 5000 rows.
  pageSize?: number;
  maxPages?: number;
}

export const refreshStaleRatings = async (deps: RatingsRefreshDeps = {}) => {
  const db = deps.prisma ?? prisma;
  const refresh = deps.refresh ?? ((orderId: string) => refreshRatingsForOrder(db, orderId));
  const runStartedAt = (deps.now ?? (() => new Date()))();
  const pageSize = deps.pageSize ?? RATINGS_PAGE_SIZE;
  const maxPages = deps.maxPages ?? RATINGS_MAX_PAGES;

  const previous = await readRatingsWatermark(db);
  const since = ratingsSince(runStartedAt, previous);
  const where = ratingsWhere(since);

  // Page through the whole window, oldest first. A single take:100 left
  // everything past the first hundred orders unvisited; ordering by updatedAt
  // also means a pass that runs out of pages can record exactly how far it got.
  let cursor: string | undefined;
  let refreshed = 0;
  let covered = since;
  // The updatedAt of the last order that actually refreshed. The mark is taken
  // from this and not from the page's last row: an order whose refresh threw was
  // written behind the new watermark and never revisited, which made the record
  // claim coverage the pass did not have.
  let lastRefreshedAt: Date | null = null;
  let hitCap = false;

  for (let page = 0; page < maxPages; page++) {
    const batch = await db.orders.findMany({
      where,
      select: { id: true, updatedAt: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: pageSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    if (batch.length === 0) break;

    for (const order of batch) {
      try {
        await refresh(order.id);
        refreshed++;
        if (order.updatedAt) lastRefreshedAt = order.updatedAt;
      } catch (orderError) {
        logger.error(`[order-lifecycle] Could not refresh ratings for order ${order.id}: ${orderError}`);
      }
    }

    const last = batch[batch.length - 1];
    if (lastRefreshedAt) covered = lastRefreshedAt;
    cursor = last.id;

    if (batch.length < pageSize) break;
    if (page === maxPages - 1) hitCap = true;
  }

  const watermark = nextWatermark({ runStartedAt, covered, hitCap, previous });
  await writeRatingsWatermark(db, watermark);

  return { refreshed, since, watermark, hitCap };
};

export const refreshStaleRatingsJob = scheduleJob('order-refresh-ratings', '*/15 * * * *', trackedRun('order_refresh_ratings', async () => {
  try {
    if (!(await acquireCronLock('order-refresh-ratings', 10 * 60 * 1000))) return { skipped: true as const };

    const result = await refreshStaleRatings();

    if (result.refreshed > 0) {
      logger.info(`[order-lifecycle] Refreshed ratings for ${result.refreshed} changed order(s)`);
    }
    if (result.hitCap) {
      // The backlog is larger than one pass. The watermark stopped at the last
      // order this pass read, so the next pass continues from there rather than
      // skipping the rest.
      logger.warning(`[order-lifecycle] Ratings refresh hit its page cap reading from ${result.since.toISOString()}; continuing from ${result.watermark.toISOString()}`);
    }

    return { details: { refreshed: result.refreshed, since: result.since.toISOString(), hitCap: result.hitCap } };
  } catch (error) {
    logger.error(`[order-lifecycle] refreshStaleRatingsJob failed: ${error}`);
    throw error;
  }
}));

// ─── Job 8: Reconcile coupon usage counters ──────────────────────────────────
// Runs hourly. The undo of a cancellation cannot give a use back to the
// counter on three paths (the coupon row is gone, the code is at its cap, or
// another use landed first) while it must still restore the redemption row, so
// usedCount can sit below the rows, and the gap compounds across cancels. The
// per-user limit counts rows and is never affected; this keeps the global cap
// honest. The window it leaves is the window in which a capped code can sit one
// use too loose, so it is hourly rather than daily: one grouped count, one
// findMany and at most 50 writes cost nothing. The same code has an operator
// entry with a dry run (bundle it: ts-node does not run on this repo's
// TypeScript 6):
//   npx esbuild apps/order-service/src/jobs/coupon-usage-reconcile.cli.ts \
//     --bundle --platform=node --format=cjs --target=node20 \
//     --external:@prisma/client \
//     --outfile=node_modules/.cache/coupon-usage-reconcile.cjs
//   DATABASE_URL='mongodb://...' node node_modules/.cache/coupon-usage-reconcile.cjs
export const COUPON_RECONCILE_ALERT_TITLE = 'Coupon usage reconcile stopped without writing';

// A run that stops on the ceiling records success with nothing written, every
// hour, in a log nobody reads. Since this job is the only thing that heals the
// counter drift, a silent stop is the failure that matters: the admin is told
// once an hour while it keeps stopping.
export const alertCouponReconcileStopped = async (message: string) => {
  try {
    const adminUser = await adminRecipient(logger);
    if (!adminUser) {
      logger.warning(
        `[order-lifecycle] ${COUPON_RECONCILE_ALERT_TITLE} was not written: no admin account exists to receive it.`,
      );
      return;
    }
    const alreadyTold = await prisma.notifications.findFirst({
      where: {
        receiverId: adminUser.id,
        title: COUPON_RECONCILE_ALERT_TITLE,
        createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (alreadyTold) return;
    await prisma.notifications.create({
      data: {
        title: COUPON_RECONCILE_ALERT_TITLE,
        message,
        creatorId: adminUser.id,
        receiverId: adminUser.id,
        redirect_link: `/dashboard/cron-jobs`,
      },
    });
    logger.info(`[order-lifecycle] Told admin ${adminUser.id}: ${COUPON_RECONCILE_ALERT_TITLE}.`);
  } catch (notifyError) {
    logger.error(`[order-lifecycle] Could not alert the admin about the coupon usage reconcile: ${notifyError}`);
  }
};

// The job body, with the pieces it depends on injectable so the stop path can
// be tested without a database.
export const runCouponUsageReconcile = async ({
  prisma: client,
  logger: log,
  reconcile = reconcileCouponUsage,
  alert = alertCouponReconcileStopped,
}: {
  prisma: any;
  logger: any;
  reconcile?: typeof reconcileCouponUsage;
  alert?: (message: string) => Promise<void>;
}) => {
  const result = await reconcile({ prisma: client, logger: log, apply: true });
  if (result.stopped) {
    if (result.fixed > 0) {
      // A run that writes its slice and leaves the rest is working the backlog
      // off, not stuck: it wrote what it was allowed to. The alert below is for
      // the run that stopped with nothing written, which is the one that means
      // the drift will keep growing.
      // No subtraction here: `differing` counts every coupon that differs,
      // including ones this job can never write, so a "left" figure computed from
      // it would be wrong. The count that differs and the count written are both
      // exact; the rest wait for the next run, as the stop message says.
      log.warning(
        `[order-lifecycle] Coupon usage reconcile fixed ${result.fixed} of the ${result.differing} coupons that differ; the rest wait for the next run (${result.stopped}).`,
      );
    } else {
      await alert(
        `The coupon usage reconcile stopped without writing: ${result.stopped}. Coupon counters stay out of step until a run completes, so the drift keeps growing: look at why so many coupons differ, then clear the backlog with the CLI (--apply --max-fixes N).`,
      );
    }
  }
  return result;
};

export const reconcileCouponUsageJob = scheduleJob('order-reconcile-coupon-usage', '23 * * * *', trackedRun('order_reconcile_coupon_usage', async () => {
  if (!(await acquireCronLock('order-reconcile-coupon-usage', 50 * 60 * 1000))) {
    return { skipped: true as const };
  }
  const result = await runCouponUsageReconcile({ prisma, logger });
  return { details: { ...result } };
}));

// Reserved stock has the same shape of problem as the coupon counter, in the
// money path: products.reservedStock can end up short of the held reservation
// rows, and every commit or release that then looks for those units takes the
// line from available stock instead. The sale completes and the two stay out of
// step, so the shortfall only grew. This recounts them hourly, raises a counter
// that is short, and reports - never writes - a counter that is above its rows,
// because a checkout session from before the reservation table holds units with
// no row at all. The same code has an operator entry with a dry run:
//   npx esbuild apps/order-service/src/jobs/stock-reconcile.cli.ts \
//     --bundle --platform=node --format=cjs --target=node20 \
//     --external:@prisma/client \
//     --outfile=node_modules/.cache/stock-reconcile.cjs
//   DATABASE_URL='mongodb://...' node node_modules/.cache/stock-reconcile.cjs
export const STOCK_RECONCILE_ALERT_TITLE = 'Reserved stock reconcile stopped without writing';

// The coupon side alerts on a stop and the stock side only logged. That was
// defensible while a stop meant "the ceiling was hit and the backlog is being
// worked off"; now one group key the job cannot read stops every product's
// counter repair, and the only trace was a log line nobody reads. Same shape as
// the coupon alert, once an hour while it keeps stopping.
export const alertStockReconcileStopped = async (message: string) => {
  try {
    const adminUser = await prisma.users.findFirst({
      where: { role: 'admin' },
      select: { id: true },
    });
    if (!adminUser) return;
    const alreadyTold = await prisma.notifications.findFirst({
      where: {
        receiverId: adminUser.id,
        title: STOCK_RECONCILE_ALERT_TITLE,
        createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (alreadyTold) return;
    await prisma.notifications.create({
      data: {
        title: STOCK_RECONCILE_ALERT_TITLE,
        message,
        creatorId: adminUser.id,
        receiverId: adminUser.id,
        redirect_link: `/dashboard/cron-jobs`,
      },
    });
  } catch (notifyError) {
    logger.error(`[order-lifecycle] Could not alert the admin about the reserved stock reconcile: ${notifyError}`);
  }
};

export const runReservedStockReconcile = async ({
  prisma: client,
  logger: log,
  reconcile = reconcileReservedStock,
  alert = alertStockReconcileStopped,
}: {
  prisma: any;
  logger: any;
  reconcile?: typeof reconcileReservedStock;
  alert?: (message: string) => Promise<void>;
}) => {
  const result = await reconcile({ prisma: client, logger: log, apply: true });
  if (result.stopped) {
    if (result.fixed > 0) {
      // A run that writes its slice and leaves the rest is working the backlog
      // off, not stuck.
      log.warning(
        `[order-lifecycle] Reserved stock reconcile raised ${result.fixed} of the ${result.differing} counters that were short; the rest wait for the next run (${result.stopped}).`,
      );
    } else {
      // Nothing could be written. The first sentence names every cause there
      // is, because an operator reading it goes looking: a grouped row whose key
      // could not be read (the whole run stops), every differing product having
      // no reservedStock on its row, or the counters changing under the run.
      // The counters stay short until a run completes, so this is a notification
      // as well as a log line - one bad group key otherwise stops every
      // product's repair with nothing but a log to show for it.
      const message =
        `[order-lifecycle] Reserved stock reconcile stopped without writing: ${result.stopped}. ` +
        `Causes, in order: a grouped row whose key could not be read (the whole run stops until that data is fixed), ` +
        `every differing product having no reservedStock on its row${result.unwritable > 0 ? ' (run scripts/backfill-product-counters.mjs)' : ''}, ` +
        `or the counters changing under the run. ` +
        `Their counters stay short of their held rows until a run completes.`;
      log.error(message);
      await alert(message);
    }
  }
  return result;
};

export const reconcileReservedStockJob = scheduleJob('order-reconcile-reserved-stock', '41 * * * *', trackedRun('order_reconcile_reserved_stock', async () => {
  if (!(await acquireCronLock('order-reconcile-reserved-stock', 50 * 60 * 1000))) {
    return { skipped: true as const };
  }
  const result = await runReservedStockReconcile({ prisma, logger });
  return { details: { ...result } };
}));

export { markAbandonedJob, sendRecoveryEmailsJob, cleanupAbandonedOrdersJob };


// Card money is already paid, unlike the COD receipt job. Age triggers human
// follow-up only and never constitutes evidence of delivery or a refund.
export const checkCardDelivery = async () => {
  if (!(await acquireCronLock('order-card-delivery', 50 * 60 * 1000))) return { skipped: true as const };
  return { details: await reportUndeliveredCardOrders(prisma) };
};
export const cardDeliveryJob = scheduleJob('order-card-delivery', '37 * * * *', trackedRun('order_card_delivery', checkCardDelivery));

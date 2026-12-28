import { reportUnresolvedIntents, reportUndeliveredCardOrders, alertCouponReconcileStopped, alertStockReconcileStopped, alertReceiptReminderFailures } from './lifecycle-alerts';
import { scheduleJob } from '@packages/libs/lifecycle';
import prisma from '@packages/libs/prisma';
import { unsubscribeUrlFor } from '@packages/utils/unsubscribe-token';
import { sendEmail } from '@packages/mail';
import { createLogger } from '@packages/libs/logs/structured-logger';
import { stripe } from '../controllers/order/shared';
import { releaseReservation, RESERVATION_MS } from '../utils/stock-reservation';
import redis from '@packages/libs/redis';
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
import { orderReferenceOf } from "@packages/utils/order-number";
import { buyableProductWhere } from "@packages/libs/mongo/buyable-product";
import { reconcileCouponUsage } from '../utils/coupon-usage-reconcile';
import { reconcileReservedStock } from '../utils/stock-reconcile';
import { releaseCouponClaim, sweepExpiredCouponClaims } from '../utils/coupon-claim';
import { noCaseHoldsTheMoney } from '../utils/case-rules';
import { chargebackLossAbsentWhere } from '@packages/utils/reconciliation-chargeback';
import { refundDecidedAtAll } from '../utils/refund-obligations';
import { orderTotalMinorOf } from '@packages/utils/order-total-minor';
import { isSendableRefundMinor } from '@packages/utils/cancel-refusal';
import {
  recoveryEmailBackoffMs,
  recoveryEmailClaimWhere,
  recoveryEmailDueWhere,
  recoveryEmailPage,
  RECOVERY_EMAIL_MAX_ATTEMPTS,
} from '../utils/recovery-email-filters';
import { PENDING_REFUND_SELECT, settlePendingRefund, type PendingRefundOrder, type SettleRefundDeps } from '../utils/settle-pending-refund';
import {
  stampDisputesTheWebhookMissed,
  type DisputeStampSweepDeps,
} from '../utils/dispute-stamp-sweep';
import { describeDisputeSweep, sweepDisputeOrderWrites } from '../utils/chargeback-writes-sweep';
export { settlePendingRefund };
export type { PendingRefundOrder, SettleRefundDeps };
import { syncSellerLedgerQuietly } from "../utils/seller-ledger-write";
import { receiptSweepQuery } from '../utils/receipt-reminder-filters';
import { adminRecipient } from '@packages/libs/notify/admins';
import {
  escalateUnsettledOrder,
  PAYMENT_UNCONFIRMED_AT_EXPIRY,
  PROVIDER_UNREACHABLE_AT_EXPIRY,
} from '../utils/order-expiry-escalation';
import { recordOrderEventIn, withOrderEvent } from "../utils/order-events";
import type { PrismaClient } from "@prisma/client";

const logger = createLogger('order-service');

// ─── Run bookkeeping ────────────────────────────────────────────────────────
// The admin dashboard reads these records to tell a job that stopped firing
// from one that keeps failing. A run that finds the lock held by another
// instance is not recorded: it did no work, and recording it as a success
// would hide a job that has silently stopped running its body.
// The outcome shape and the one rule for what it records live in ./job-run-status, so the
// rule can be tested without the cron wrapper this file needs.
import { jobRunStatusOf, type JobRunOutcome } from './job-run-status';
import { receiptConfirmStep } from './receipt-confirm-step';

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
  // A body that handled failures itself reports how many, and this is where that becomes
  // the status. Without it, a sweep whose every item failed recorded Success, because the
  // per-item catch is exactly what kept the body from throwing (row 669).
  const status = jobRunStatusOf(outcome);
  await recordJobRun(jobId, {
    status,
    startedAt,
    durationMs: Date.now() - started,
    ...(status === 'Failed'
      ? { error: `${outcome.failed} of the items this run handled failed; the details carry the counts` }
      : {}),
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
  prisma: Pick<typeof prisma, 'orders' | '$transaction'>;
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
        refundStatus?: string | null;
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

    // A refund that is already back ends the order here instead of leaving it
    // abandoned. The money went back, so the row's only remaining move is to stop
    // being open, and nothing else ever closes one: the drain runs only on a
    // session that has a held refund obligation, and the cleanup now keeps the
    // row rather than deleting it (rows 815, 863). Every other order leaves as
    // abandoned, which is what feeds the intent sweep.
    const refundAlreadyBack = order?.refundStatus === 'refunded';
    const moved = await withOrderEvent(
      deps.prisma,
      {
        orderId,
        kind: "payment_expired",
        actorType: "system",
        discriminator: `expiry:${order?.refundStatus ?? "none"}`,
        data: { refundAlreadyBack },
      },
      {
      // Never a stamped order: abandoning it is what feeds the intent sweep,
      // which would cancel and refund it an hour later.
      //
      // The refund state goes on the write as well as on the page read: an order
      // whose refund moved between the two must not be closed on the strength of
      // a stale read, and a close is final in a way an abandon is not.
      where: {
        id: orderId,
        status: 'pending_payment',
        AND: [
          notAwaitingReconciliation(),
          ...(refundAlreadyBack ? [{ refundStatus: 'refunded' }] : []),
        ],
      },
      data: { status: refundAlreadyBack ? 'Cancelled' : 'abandoned' },
    });
    if (moved.count === 0) return false;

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

/**
 * An order a person has declared was paid by hand, outside this system (row 1442).
 *
 * The case lane keeps the same fact on `order_cases` for a decided case. A cancelled
 * order has no case to keep it on, so the fact lives on the order and this is the one
 * read of it that decides whether money may move.
 *
 * Absent and null both mean "never declared": a row written before the column existed
 * carries neither, and must not be read as declared.
 */
const handPayoutUndeclaredWhere = () => ({
  OR: [
    { handPayoutUnrecordedDeclaredAt: null },
    { handPayoutUnrecordedDeclaredAt: { isSet: false } },
  ],
});

/**
 * The rows the unattended refund sweep may act on (row 1442 and its neighbours).
 *
 * Exported so a case can assert the population rather than re-deriving it: these
 * clauses are the whole of what stands between the sweep and a second payment, and a
 * selector a test cannot read is a selector nobody checks.
 */
export const pendingRefundSweepWhere = (checkAfter: Date) => ({
  status: 'Cancelled',
  // A row is swept when its status says a refund is in the machine, or when it carries a cap and no
  // status at all. The second arm is the owed-and-unread shape: a cancel door that could not read the
  // provider writes the figure and no status, because nothing there is an instruction to a person -
  // and no queue lists a null status, so without this arm the money sits on the row and no run ever
  // asks the provider about it. `gt: 0` rather than a sendable test: the sweep is the reader that can
  // answer "is this sendable" by asking, and a cap it cannot send is a row a person still has to see.
  OR: [
    { refundStatus: { in: ['pending', 'unverified'] } },
    { AND: [unset('refundStatus'), { refundOwedMinor: { gt: 0 } }] },
  ],
  updatedAt: { lt: checkAfter },
  AND: [
    notAwaitingReconciliation(),
    noCaseHoldsTheMoney(),
    chargebackLossAbsentWhere(),
    handPayoutUndeclaredWhere(),
  ],
});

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
  order: {
    id: string;
    paymentIntentId?: string | null;
    paidIntentSeenAt?: Date | null;
    // The figures the queued row is priced from. This decision is about the whole order - the
    // payment intent succeeded and no webhook arrived - so the figure it proves is the order's own
    // total less what has already settled, and a row that lands without it is priced by a person.
    total?: number | null;
    refundSettledMinor?: number | null;
  },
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

  // The figure this decision proves: the intent succeeded, so the whole order was paid, and what it
  // still owes is its total less what has already settled - the same arithmetic `refundPayoutPrice`
  // does on a capped row. A row whose total cannot be priced records no cap and no source rather
  // than a NaN a later decision would read as money.
  const lostWebhookSettledMinor = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
  const lostWebhookOwedMinor = orderTotalMinorOf(order.total) - lostWebhookSettledMinor;
  const lostWebhookFigure = isSendableRefundMinor(lostWebhookOwedMinor)
    ? {
        refundOwedMinor: lostWebhookOwedMinor,
        refundOwedSource: "cap",
        refundSettledBaseMinor: lostWebhookSettledMinor,
      }
    : { refundOwedMinor: null, refundOwedSource: null, refundSettledBaseMinor: null };

  const claimed = await recordOrderEventIn(
    db,
    {
      orderId: order.id,
      kind: "order_closed",
      actorType: "system",
      discriminator: "lost-webhook-refund",
      data: { reason: "the payment intent succeeded after the order was abandoned" },
    },
    {
    // The claim carries the arm as well as the page: a stamp written during the
    // grace period must still stop this cancel.
    //
    // And it carries the refund state, because this write is a refund decision:
    // it sets "pending" and hands the order to the refund job, which lists the
    // provider's refunds and pays what the order still owes. An order whose
    // refund was already decided - moving, gone back, paid by hand outside
    // Stripe, or under a bank dispute - must not be rewritten to pending here.
    // The page cannot make that call: a dispute or a hand payout can land
    // between the read and this write, and nothing in the read would show it.
    // A row this refuses keeps its pointer and is reported by the daily
    // unresolved-intent digest instead of being cancelled.
    where: {
      id: order.id,
      status: 'abandoned',
      AND: [notAwaitingReconciliation(), refundDecidedAtAll],
    },
    data: {
      status: 'Cancelled',
      refundStatus: 'pending',
      // The figure this decision proves, written with the status that queues it: the refund job pays
      // what the order still owes, and a row with no cap is a row a person has to price by hand.
      ...lostWebhookFigure,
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
        // Which of the two ends an order gets: a refund that is already back
        // closes it, anything else abandons it.
        refundStatus: true,
        // What the queued row is priced from: this sweep's cancel is a whole-order decision, and a
        // row that lands without a figure is one a person has to price afterwards.
        total: true,
        refundSettledMinor: true,
        items: { select: { productId: true, quantity: true } },
      },
      // Most stale first: a batch of fifty is a page, and the head of an
      // unordered one is whatever Mongo feels like returning. An order that
      // cannot be processed would otherwise sit in that page forever and
      // starve every order behind it.
      'checkoutExpiresAt',
    );

    const abandonIds: string[] = [];
    // Orders the automatic action cannot settle are not abandoned: they are handed to the
    // reconciliation queue with a reason code, so the decision has an owner instead of a
    // warning line. Counted rather than logged per order, because one run can meet a page of
    // them and a hundred lines is not a report.
    let escalatedCount = 0;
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
            // A live intent is not this sweep's to close, and it is not nobody's either:
            // left alone it sits in pending_payment until the intent changes on its own,
            // which for a payment nobody completed may never happen. The queue row is what
            // makes it a money question with a person on it.
            if (await escalateUnsettledOrder({ prisma, logger }, { orderId: order.id, reasonCode: PAYMENT_UNCONFIRMED_AT_EXPIRY })) {
              escalatedCount += 1;
            }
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
          // The other code on purpose: an unreadable provider is a vendor question, not the
          // money question a live intent raises, and one code for both sends it to the wrong
          // person. The order is still not abandoned - it may already be paid.
          if (await escalateUnsettledOrder({ prisma, logger }, { orderId: order.id, reasonCode: PROVIDER_UNREACHABLE_AT_EXPIRY })) {
            escalatedCount += 1;
          }
          continue;
        }
      }
      abandonIds.push(order.id);
    }

    const candidateById = new Map(candidates.map((order) => [order.id, order]));
    let abandonedCount = 0;
    let closedRefundedCount = 0;
    for (const orderId of abandonIds) {
      if (await abandonOrder(orderId, candidateById.get(orderId))) {
        if (candidateById.get(orderId)?.refundStatus === 'refunded') closedRefundedCount += 1;
        else abandonedCount += 1;
      }
    }

    if (abandonedCount > 0) {
      logger.info(`[order-lifecycle] Marked ${abandonedCount} orders as abandoned`);
    }
    if (escalatedCount > 0) {
      logger.info(`[order-lifecycle] Handed ${escalatedCount} order(s) at expiry to the reconciliation queue instead of closing them: their payment was still open at the provider, or the provider could not be asked. Each carries its own reason code and no automatic action will touch it.`);
    }
    if (closedRefundedCount > 0) {
      logger.info(`[order-lifecycle] Closed ${closedRefundedCount} order(s) whose refund had already gone back, instead of abandoning them`);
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
      {
        id: true,
        paymentIntentId: true,
        sessionId: true,
        checkoutExpiresAt: true,
        paidIntentSeenAt: true,
        // The same figures the abandonment page reads, for the same reason: the queue row this
        // function writes carries the figure its own decision proves.
        total: true,
        refundSettledMinor: true,
      },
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

    // A refunded order that is already abandoned: the abandon above leaves the
    // intent pointer behind, and the sweep just above clears it once the intent
    // is dead. This runs after that sweep, so an order it cleared this run is
    // closed in the same one, and one it could not clear waits for the run that
    // can. The pointer has to be gone first: a live intent can still be charged,
    // and the webhook may only claim a pending_payment or abandoned order, so
    // closing one early would lose the charge instead of the refund.
    const refundedClosable = await sweepPage(
      {
        status: 'abandoned',
        refundStatus: 'refunded',
        AND: [notAwaitingReconciliation(), unset('paymentIntentId'), ...noCaseHoldsTheMoney().AND],
      },
      { id: true },
      'updatedAt',
    );
    const refundedIds = refundedClosable.map((row) => row.id);
    // One order at a time, with the same clause the batch carried: the batch
    // could not say which of its ids it moved, so no event could be attributed to
    // an order, and a log that cannot name its subject is not a record.
    let closedRefunded: { count: number } = { count: 0 };
    for (const refundedId of refundedIds) {
      const closedOne = await withOrderEvent(
        prisma,
        {
          orderId: refundedId,
          kind: 'order_closed',
          actorType: 'system',
          discriminator: 'refund-already-back',
          data: { reason: 'the refund had already gone back' },
        },
        {
          // Every clause again on the write: the state that makes the close
          // safe, the pointer that makes it final, the case clause every
          // unattended close carries, and the stamp.
          where: {
            id: refundedId,
            status: 'abandoned',
            refundStatus: 'refunded',
            AND: [notAwaitingReconciliation(), unset('paymentIntentId'), ...noCaseHoldsTheMoney().AND],
          },
          data: { status: 'Cancelled', updatedAt: new Date() },
        },
      );
      closedRefunded = { count: closedRefunded.count + closedOne.count };
    }
    if (Number(closedRefunded?.count ?? 0) > 0) {
      logger.info(`[order-lifecycle] Closed ${closedRefunded.count} abandoned order(s) whose refund had already gone back`);
    }

    return { details: { abandoned: abandonedCount, closedRefunded: closedRefundedCount + Number(closedRefunded?.count ?? 0) } };
  } catch (error) {
    logger.error(`[order-lifecycle] markAbandonedJob failed: ${error}`);
    throw error;
  }
};

// max-gap: 15m
const markAbandonedJob = scheduleJob('order-mark-abandoned', '*/15 * * * *', trackedRun('order_mark_abandoned', sweepAbandonedOrders));

// ─── Job 2: Send recovery emails for abandoned orders ────────────────────────
// Runs every 30 minutes. Finds abandoned orders where no recovery email has been
// sent yet and the order has been abandoned for at least 1 hour.
// Fetches product details for the email template, sends the email, marks sentAt.
// max-gap: 30m
const sendRecoveryEmailsJob = scheduleJob('order-recovery-emails', '*/30 * * * *', trackedRun('order_recovery_emails', async () => {
  try {
    if (!(await acquireCronLock('order-recovery-emails', 25 * 60 * 1000))) return { skipped: true as const };
    const cutoff = new Date(Date.now() - RECOVERY_EMAIL_DELAY_MS);

    const abandonedOrders = await prisma.orders.findMany({
      // Never-checked orders lead the page, and a recently skipped or sent
      // order leaves it. The selection and retry windows live in recovery-email-filters.ts.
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

        // Use the same eligibility rule as the product service's cart reminder.
        const productIds = order.items.map((item) => item.productId);
        const products = await prisma.products.findMany({
          where: { id: { in: productIds }, ...buyableProductWhere },
          select: { id: true, title: true, images: true },
        });
        const productById = new Map(products.map((product) => [product.id, product]));
        const cartItems = order.items.flatMap((item) => {
          const product = productById.get(item.productId);
          if (!product) return [];
          return [{
            name: product.title,
            image: product.images[0]?.url || null,
            quantity: item.quantity,
            price: item.price,
          }];
        });
        if (cartItems.length === 0) {
          // Keep this out of the next page without claiming a send or changing
          // the order age used by the retention job.
          const skipped = await prisma.orders.updateMany({
            where: { ...recoveryEmailDueWhere(cutoff), id: order.id, updatedAt: order.updatedAt },
            data: { recoveryEmailUnavailableAt: new Date(Date.now()), updatedAt: order.updatedAt },
          });
          if (skipped.count === 0) {
            logger.info(`[order-lifecycle] Did not defer recovery email for order ${order.id}: the order no longer matches the recovery page as read.`);
          }
          continue;
        }

        // Keep the checkout total (including any coupon) if all lines survived.
        // For a partial reminder, quote only the displayed lines, at their saved prices.
        const totalAmount =
          cartItems.length === order.items.length
            ? order.total
            : cartItems.reduce((sum, item) => sum + item.price * item.quantity, 0);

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
            totalAmount,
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
// The decision itself lives in ./receipt-confirm-step, where it can be tested without the
// cron lock, the schedule wrapper and a database - and where the two arms that keep a buyer
// who was never asked from being auto-confirmed are written down once.

// max-gap: 1h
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
        // The reminder below names the order to the buyer, so it carries the number.
        orderNumber: true,
        userId: true,
        deliveredAt: true,
        deliveryConfirmReminderSentAt: true,
        deliveryConfirmReminderAttemptedAt: true,
        // The confirm arm is gated on the cash being recorded: a COD order with no remittance
        // has no earning row, so confirming it would move it to Paid with nothing behind it.
        cashRemittedAt: true,
        paymentMethod: true,
      },
    });

    const now = Date.now();
    // A page is a mix of orders that need nothing yet and orders that need work, and
    // every per-order failure used to leave the run reading Success, because the catch
    // below is exactly what kept the body from throwing (row 669). These counts are what
    // the run record is decided from, and they are also what lets a reader tell a page
    // with nothing to do from a page where everything failed.
    let confirmed = 0;
    let reminded = 0;
    let failed = 0;
    // Of `failed`, the ones where the reminder itself did not go out. Kept apart from the count
    // above because a page can fail for a reason that is not the send - a claim that threw, a
    // write that refused - and the notice written at the end says which one happened.
    let failedSends = 0;
    // The ids, because the notice at the end is the only place a person hears about them, and an
    // alert that says "some orders" sends the reader to the whole order list to find them.
    const stranded: string[] = [];
    // Orders confirmed with an attempt on record and no reminder ever sent. The confirm arm
    // requires the sent stamp, so this can only be non-zero if that gate stops reading it -
    // it is the tripwire for exactly the regression this cut closed, and it rides the run's
    // details where the admin cron page shows it.
    let confirmedUnasked = 0;
    for (const order of candidates) {
      const step = receiptConfirmStep(order, now);
      try {
        if (step === 'confirm') {
          // Claim while still Pending so a buyer tap cannot double-transition.
          // deliveryDisputedAt: null is re-checked at the claim: a dispute
          // opened after the read must not be auto-confirmed into Paid.
          const claimed = await withOrderEvent(
            prisma,
            {
              orderId: order.id,
              kind: 'receipt_confirmed',
              actorType: 'system',
              discriminator: 'auto-confirm-7-days',
              data: { by: 'auto' },
            },
            {
              where: { id: order.id, status: 'Pending', AND: [unset('deliveryDisputedAt')] },
              data: { status: 'Paid', deliveryConfirmedAt: new Date(), updatedAt: new Date() },
            },
          );
          if (claimed.count === 1) {
            confirmed += 1;
            if (!order.deliveryConfirmReminderSentAt) confirmedUnasked += 1;
            logger.info(`[order-lifecycle] Auto-confirmed receipt for COD order ${order.id} 7 days after delivery.`);
            // A confirmed cash order still has no money in the seller's wallet
            // until the courier's cash is remitted, so this writes nothing today.
            // It is called for the same reason the buyer's own confirmation calls
            // it: the auto-confirm is that transition happening without the buyer,
            // and one of the two paths writing the ledger would be a difference
            // nobody could explain from the order.
            await syncSellerLedgerQuietly(order.id, logger);
          }
        } else if (step === 'remind') {
          // The reminder is sent before its stamp is written. The stamp used to
          // come first and be put back when the send failed, and a rollback that
          // failed itself left it in place: no later run sent the reminder, and at
          // day 7 the order was confirmed without the buyer ever being asked. In
          // this order a failed send leaves nothing to roll back and the next run
          // tries again. The cost is the other mistake - a send that lands whose
          // stamp then fails to write sends a second reminder - and a duplicate
          // reminder is the smaller harm of the two.
          try {
            await prisma.notifications.create({
              data: {
                title: 'Did your order arrive?',
                message: `Order ${orderReferenceOf(order)} was delivered a few days ago. Please confirm you received it, or tell us if there is a problem. If we do not hear from you, it will be marked as received automatically.`,
                creatorId: order.userId,
                receiverId: order.userId,
                redirect_link: `/order/${order.id}`,
              },
            });
          } catch (notifyError) {
            // The send failed. The reminder stamp is still not written, so the next run
            // sends it again - but the attempt is recorded, because otherwise the only
            // record of "we tried to ask" is a log line. The attempt is a record and not a
            // gate: an order whose send keeps failing does not auto-confirm, because a failed
            // send is not an asking (receipt-confirm-step.ts), so it waits with this row
            // visible on the admin's page and the run recorded Failed.
            await prisma.orders.updateMany({
              where: { id: order.id, AND: [unset('deliveryConfirmReminderAttemptedAt')] },
              data: { deliveryConfirmReminderAttemptedAt: new Date() },
            });
            failed += 1;
            failedSends += 1;
            stranded.push(order.id);
            logger.error(
              `[order-lifecycle] Receipt reminder for COD order ${order.id} failed; nothing was stamped, so the next run sends it again: ${notifyError}`,
            );
            continue;
          }
          reminded += 1;
          const stamped = await prisma.orders.updateMany({
            where: { id: order.id, AND: [unset('deliveryConfirmReminderSentAt')] },
            // The attempt goes with the stamp, in one write: a row that was reminded has an
            // attempt, and the two facts cannot disagree about whether the buyer was asked.
            data: { deliveryConfirmReminderSentAt: new Date(), deliveryConfirmReminderAttemptedAt: new Date() },
          });
          if (claimedReminder(stamped)) {
            logger.info(`[order-lifecycle] Sent receipt reminder for COD order ${order.id}.`);
          } else {
            // The send landed and the stamp was already taken, so another run
            // stamped this order in the same window: the duplicate has already
            // happened, not later. The comment above accepts it as the smaller
            // harm; what was missing is that the accepted cost left no trace, in a
            // file where every other guarded write's zero gets a line of its own.
            logger.info(
              `[order-lifecycle] Receipt reminder for COD order ${order.id} was sent but the stamp was already taken, so the buyer may have been reminded twice.`,
            );
          }
        }
      } catch (orderError) {
        failed += 1;
        stranded.push(order.id);
        logger.error(`[order-lifecycle] Failed to process receipt confirmation for order ${order.id}: ${orderError}`);
      }
    }
    // The counts go out with the run, and `failed` is what decides its status: a sweep
    // that threw on every order now records Failed with the reason, instead of Success
    // with an empty body. That badge is also the whole of the trace unless someone is
    // looking at the cron page, which is what the notice below is for.
    await alertReceiptReminderFailures(prisma, logger, redis, { failed, failedSends, confirmedUnasked, stranded });
    return {
      details: { scanned: candidates.length, confirmed, confirmedUnasked, reminded, failed, failedSends },
      failed,
    };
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


// The sweep's own body, named and given its dependencies, so a case can reach it. The cron helper
// registers the job from a closure, so before this the only way to exercise the sweep was to mock
// the module's imports - a mock-the-world test that could not make one order fail and watch what the
// sweep did about it. The deps are the shape `settlePendingRefund` already takes, which is why its
// cases read cleanly, and the case for this one reads the same way.
export type RefundReconciliationDeps = {
  /** The same client the registered job uses; a case passes a double. */
  db: typeof prisma;
  /** The per-order step. Injected because a case has to make one order throw. */
  settleOne: typeof settlePendingRefund;
  /** What the sweep says when orders failed, injected so a case can read it. */
  alert: typeof alertRefundJobFailure;
  logger: typeof logger;
};

export const runRefundReconciliation = async (deps: RefundReconciliationDeps) => {
  const { db, settleOne, alert } = deps;
  // Shadowed deliberately: the body below is the job's own text and reads `logger` the way the
  // module does, so swapping the call sites without renaming the binding keeps this extraction
  // reviewable line by line against the closure it came from.
  const logger = deps.logger;
  {
    const checkAfter = new Date(Date.now() - REFUND_CHECK_DELAY_MS);

    const pendingRefunds = await db.orders.findMany({
      where: pendingRefundSweepWhere(checkAfter),
      // One projection, shared with the CLI: the amount a person still owes is the
      // cap less the money that has gone back, so a field dropped here prices the
      // row as though nothing had ever been refunded.
      select: { ...PENDING_REFUND_SELECT },
      // Oldest first. An in-flight refund now stays pending across runs, so a
      // backlog can build, and take: 50 with no order would let the newest rows
      // keep the oldest ones out of the sweep forever.
      orderBy: { updatedAt: 'asc' },
      take: 50,
    });

    if (pendingRefunds.length === 0) return {};

    // Required rather than imported, and typed: processRefund builds the Stripe client at
    // module load, so a top-level import makes every module that reaches this job fail
    // without STRIPE_SECRET_KEY - ten suites did, when it was tried. The `typeof import`
    // is what the bare require lacked: it puts these three back in the TypeScript program,
    // so a shape change to any of them fails the type-check instead of failing at run time
    // in the sweep.
    const { refundAlreadyIssued, refundAtProvider, processRefund } =
      require('../utils/processRefund') as typeof import('../utils/processRefund');

    // Every number below is counted on the branch where the thing happened, and `checked` is counted
    // the same way rather than taken from the page length: `checked === settled + pending + manual +
    // skipped + unknown + failed` then holds by construction, and a `continue`, a `break` or a guard added
    // later cannot quietly break it. No number here is another number subtracted - a subtraction is
    // right exactly when nothing fails, which is the shape this row was filed for.
    const tally = { checked: 0, settled: 0, pending: 0, manual: 0, skipped: 0, unknown: 0, failed: 0 };
    let lastFailure = '';
    for (const order of pendingRefunds) {
      tally.checked += 1;
      try {
        const { state } = await settleOne(order, {
          prisma: db as any,
          refundAlreadyIssued,
          refundStateAtProvider: refundAtProvider,
          processRefund,
          logger,
        });
        // `refunded` is the only state in which money went back; `pending` is the ordinary answer
        // for a card refund, `manual` is the hand-over, and `skipped` is another runner's row.
        if (state === 'refunded') tally.settled += 1;
        else if (state === 'pending') tally.pending += 1;
        else if (state === 'manual') tally.manual += 1;
        else if (state === 'skipped') tally.skipped += 1;
        // A member added to `SettleState` lands here rather than in no bucket, so `checked` keeps
        // equalling the sum by construction and the new state shows up as a number that is
        // obviously wrong instead of one that quietly stops adding up. The union is closed at four
        // today, so this branch is provably unreachable right now - it is here for the day it is
        // not, and a change whose point is that a number must not lie should not carry a number
        // that lies the moment someone widens the union.
        else tally.unknown += 1;
      } catch (orderError) {
        tally.failed += 1;
        // The step this catch wraps does not write in one place: `settlePendingRefund` writes
        // through more than one transaction and through several bare writes on `db`, one of them
        // outside any transaction, so no line here can name which write threw. The error does, when
        // a write is what failed, and that is what this line carries. It matters that the shape is
        // not described as one transaction: a throw can leave the provider's refund accepted, the
        // `refund_committed` event unappended and the row still `pending`, which is the state the
        // pending-request arm exists to describe. What this line must not do is claim a write it
        // does not know, and the sentence it used to print claimed even less - "Failed to reconcile
        // refund for order X" - which a reader cannot tell apart from a provider that refused. So it
        // names the order, the step that threw, and the error's own message.
        const said = orderError instanceof Error ? orderError.message : String(orderError);
        lastFailure = `${order.id}: ${said}`;
        logger.error(
          `[order-lifecycle] settlePendingRefund threw for order ${order.id}, so its refund was not settled in this run: ${said}`,
        );
      }
    }
    if (tally.failed > 0) {
      await alert(
        `${tally.failed} cancelled order(s) could not be checked for their refund in the last run, so their refunds are not being settled. Last error: ${lastFailure}`,
      );
    }
    // The counts go out with the run, and `failed` is what decides its status. This sweep catches
    // per order so one bad row cannot abort the page - and that catch is also what kept the run
    // from throwing, so an empty object recorded Success for a run whose every order failed. The
    // alert above tells a person; this is what the job-runs table and its badge read, and a money
    // path reporting health it does not have is the defect, not the missing sentence.
    return {
      failed: tally.failed,
      details: {
        checked: tally.checked,
        settled: tally.settled,
        pending: tally.pending,
        manual: tally.manual,
        skipped: tally.skipped,
        unknown: tally.unknown,
        failed: tally.failed,
        ...(tally.failed > 0 ? { lastFailure } : {}),
      },
    };
  }
};

// max-gap: 30m
export const reconcileRefundsJob = scheduleJob('order-reconcile-refunds', '*/30 * * * *', trackedRun('order_reconcile_refunds', async () => {
  // The lock and the run-level failure report stay with the job rather than the sweep: the lock is
  // what stops two instances sweeping at once, which is a property of the registration, and the
  // catch below reports a run that died rather than an order that failed. The sweep owns the
  // per-order work and its own summary, which is what a case drives.
  try {
    if (!(await acquireCronLock('order-reconcile-refunds', 25 * 60 * 1000))) return { skipped: true as const };
    return await runRefundReconciliation({
      db: prisma,
      settleOne: settlePendingRefund,
      alert: alertRefundJobFailure,
      logger,
    });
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
        //
        // And no refund record either. The pointer proves no intent can still be
        // charged; this proves no refund question is still on the row. An order
        // nothing ever closed - still pending_payment when it was abandoned, with
        // a refund queued, paid back, paid by hand or under a bank dispute - has
        // that question recorded on the row and nowhere else, and this delete
        // takes the row out of every isDeleted-filtered read, the refund and
        // reconcile paths included. Row 815 is that: the payout was made, the
        // order was cleaned up thirty days later, and nothing was left saying the
        // buyer had been paid.
        //
        // The wider question, not the drain's: refundNotDecided lets "pending"
        // through on purpose, because in the drain a pending refund still has a
        // move to make. Here the row is the only record that the refund is owed.
        // The cost, so it is not a surprise: an abandoned order that carries a
        // refund record is never cleaned up at all, and stays in the table.
        AND: [unset("paymentIntentId"), refundDecidedAtAll],
      },
      data: {
        isDeleted: true,
        deletedAt: new Date(),
      },
    });

    if (result.count > 0) {
      logger.info(`[order-lifecycle] Soft-deleted ${result.count} old abandoned orders`);
    }

    const unresolvedIntents = await reportUnresolvedIntents(prisma, logger);
    return { details: { deleted: result.count, unresolvedIntents } };
  } catch (error) {
    logger.error(`[order-lifecycle] cleanupAbandonedOrdersJob failed: ${error}`);
    throw error;
  }
};

// The hour is a wall clock, so it says which one: the cart jobs pass "UTC" and
// this one used to inherit the container's timezone, which nothing in the repo
// pins (row 403).
// ─── Job: stamp a dispute the webhook never delivered ───────────────────────
// Row 1496. The dispute stamp is the only thing between a `manual` refund row and a
// hand payout, and it is written only by the Stripe dispute handler. A delivery the
// provider gave up on - an endpoint that was down, a signature it refused, a delivery
// that matched no order - leaves the row unstamped and payable by hand, and nothing
// downstream asks the provider again. This sweep does: the rows queued for a refund, the
// ones no run has asked yet first and then the ones asked longest ago, one provider
// question per payment, stamped with the handler's own where and its own reason when the
// payment has a dispute the handler never recorded and the provider does not report as won.
// The body, exported with its dependencies so a spec can exercise it. The callback below
// is the wiring: the sweep's own provider failures are handled per payment and logged
// there, and what reaches the catch is the read, the write, or the provider client itself.
// The last of those is not a provider failure and must not be recorded as a successful
// run: a client with no dispute reader throws on every payment, and read per payment it
// would be one warning and no stamp, every twenty minutes, forever.
export type DisputeStampSweepJobDeps = {
  orders: DisputeStampSweepDeps['orders'];
  // The dispute records behind the ids an order names: the repair pass reads their outcome and amount, because a
  // debit written on a guess is the fault it exists to undo.
  disputeRows: DisputeStampSweepDeps['disputeRows'];
  // The ledger reader the sweep recomputes a loss figure from when its stamp lands on a row that
  // already carries a loss (row 2054).
  ledger: DisputeStampSweepDeps['ledger'];
  disputes: DisputeStampSweepDeps['disputes'] | undefined;
  logger: DisputeStampSweepDeps['logger'];
};

export const runDisputeStampSweepJob = async (
  deps: DisputeStampSweepJobDeps
): Promise<{ details?: Record<string, unknown>; skipped?: boolean }> => {
  try {
    if (!(await acquireCronLock('order-dispute-stamp-sweep', 15 * 60 * 1000))) {
      return { skipped: true as const };
    }
    const swept = await stampDisputesTheWebhookMissed({
      orders: deps.orders,
      ledger: deps.ledger,
      disputeRows: deps.disputeRows,
      // The debit comes from the dispute record through this writer, never from the figure under repair.
      syncLedger: (orderId: string) => syncSellerLedgerQuietly(orderId, deps.logger),
      // A missing reader is refused by the sweep before it reads a row, so it arrives here
      // as an error naming what is missing rather than as a page of warnings.
      disputes: deps.disputes as DisputeStampSweepDeps['disputes'],
      logger: deps.logger,
    });
    // A page whose every ask the provider refused read nothing and stamped nothing. The
    // rows keep their place and the next run asks again, so the sweep keeps its schedule,
    // but the run is not a success: recorded as one, a provider that has stopped answering
    // reads on the dashboard exactly like a sweep with nothing to stamp. The throw is what
    // records it, because the run's status is the only thing the dashboard reads - a
    // `failed` field in the details is a number nothing looks at.
    if (swept.asked > 0 && swept.failed === swept.asked) {
      throw new Error(
        `[order-lifecycle] every one of the ${swept.asked} payment(s) on this page could not be read, so nothing was stamped and none of the ${swept.looked} queued refund row(s) was answered for. The rows keep their place and the next run asks again.`
      );
    }
    return { details: { ...swept } };
  } catch (error: any) {
    // The read or the write failing leaves every row where it was and the next run to try
    // again. It is thrown on rather than turned into details, because `trackedRun` records
    // the run's status from what this returns and a run that read nothing is not a
    // success: details saying `failed` is a field nothing on the dashboard reads.
    deps.logger.error(
      `[order-lifecycle] dispute stamp sweep failed: ${String(error?.message ?? error)}`
    );
    throw error;
  }
};

// max-gap: 20m
export const disputeStampSweepJob = scheduleJob(
  'order-dispute-stamp-sweep',
  '*/20 * * * *',
  trackedRun('order_dispute_stamp_sweep', () =>
    runDisputeStampSweepJob({
      orders: prisma.orders as any,
      ledger: prisma.ledger_entries as any,
      disputeRows: prisma.chargeback_disputes as any,
      disputes: (stripe as any).disputes,
      logger,
    })
  )
);

// ─── Job: apply a dispute decision a crash left unapplied ───────────────────
// The dispute handler commits a closed decision to the dispute row before it touches the
// orders of the payment, and it marks that row with `ordersWrittenAt: null` in the same
// write. A throw in between is caught and queued; a hard crash - SIGKILL, an OOM, a deploy
// - runs no catch, and if the provider's retry never comes the row is left decided with
// untouched orders and nothing in the queue naming it. This sweep is the only thing that
// looks for that state, and the marker is exact: a decided row carrying null is a crash.
// The body is exported with its dependencies so a spec can run it the way the cron does.
export type DisputeWritesSweepJobDeps = {
  sweep: typeof sweepDisputeOrderWrites;
  logger: { info: (...args: any[]) => void; warning: (...args: any[]) => void; error: (...args: any[]) => void };
};

export const runDisputeWritesSweepJob = async (
  deps: DisputeWritesSweepJobDeps
): Promise<{ details?: Record<string, unknown>; skipped?: boolean }> => {
  try {
    if (!(await acquireCronLock('order-dispute-writes-sweep', 15 * 60 * 1000))) {
      return { skipped: true as const };
    }
    const result = await deps.sweep();
    // One sentence for the log and the same counts for the record, so the line a person
    // reads at the time and the run the dashboard keeps cannot disagree.
    const described = describeDisputeSweep(result);
    deps.logger.info(`[order-lifecycle] ${described.sentence}`);
    // A page where every row failed is not a run that found nothing to do. The rows keep
    // their marker and the next run tries them again, so the sweep keeps its schedule, but
    // the run is recorded as a failure: `trackedRun` reads the status and nothing else, and
    // a success carrying a `queued` count is a field nothing on the dashboard reads. A
    // single failed row among completed ones is not a failed run - the repair did its work,
    // and the row it could not apply is logged with its ids.
    if (result.looked > 0 && result.completed === 0 && result.queued === result.looked) {
      throw new Error(
        `[order-lifecycle] all ${result.looked} decided dispute row(s) on this page could not be applied to their orders, so no decision was repaired and every one of them is still pending. The rows keep their place and the next run tries again.`
      );
    }
    return { details: described.details };
  } catch (error: any) {
    deps.logger.error(
      `[order-lifecycle] dispute writes sweep failed: ${String(error?.message ?? error)}`
    );
    throw error;
  }
};

// max-gap: 15m
export const disputeWritesSweepJob = scheduleJob(
  'order-dispute-writes-sweep',
  '*/15 * * * *',
  trackedRun('order_dispute_writes_sweep', () =>
    runDisputeWritesSweepJob({ sweep: sweepDisputeOrderWrites, logger })
  )
);

// max-gap: 1d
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

// max-gap: 15m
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

// The job body, with the pieces it depends on injectable so the stop path can
// be tested without a database.
export const runCouponUsageReconcile = async ({
  prisma: client,
  logger: log,
  reconcile = reconcileCouponUsage,
  alert,
}: {
  prisma: PrismaClient;
  logger: any;
  reconcile?: typeof reconcileCouponUsage;
  alert?: (message: string) => Promise<void>;
}) => {
  const notify = alert ?? ((message: string) => alertCouponReconcileStopped(client, log, message));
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
      await notify(
        `The coupon usage reconcile stopped without writing: ${result.stopped}. Coupon counters stay out of step until a run completes, so the drift keeps growing: look at why so many coupons differ, then clear the backlog with the CLI (--apply --max-fixes N).`,
      );
    }
  }
  return result;
};

// max-gap: 1h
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

export const runReservedStockReconcile = async ({
  prisma: client,
  logger: log,
  reconcile = reconcileReservedStock,
  alert,
}: {
  prisma: PrismaClient;
  logger: any;
  reconcile?: typeof reconcileReservedStock;
  alert?: (message: string) => Promise<void>;
}) => {
  const notify = alert ?? ((message: string) => alertStockReconcileStopped(client, log, message));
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
      await notify(message);
    }
  }
  return result;
};

// max-gap: 1h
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
  return { details: await reportUndeliveredCardOrders(prisma, logger) };
};
// max-gap: 1h
export const cardDeliveryJob = scheduleJob('order-card-delivery', '37 * * * *', trackedRun('order_card_delivery', checkCardDelivery));

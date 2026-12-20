import { adminRecipientId } from '@packages/libs/notify/admin-recipient';
import { orderReferenceOf } from '@packages/utils/order-number';
import { ADMIN_ROLE_WHERE, isActiveAdmin, unresolvedIntentAgeWhere, undeliveredCardWhere, awaitingShipmentCardWhere, REMINDER_CAP } from './lifecycle-alert-filters';
import type { PrismaClient } from "@prisma/client";

export const UNRESOLVED_INTENT_ALERT_TITLE = 'Checkout payment intents need manual review';

// Dedupe by calendar day, not by a rolling 24 hours. Both alerts ride a cron
// whose spacing is a day (03:00 daily for the intent digest, hourly for the
// card job), so a run that starts even a few hundred milliseconds earlier than
// the previous one sees yesterday's row as "recent" and skips: the daily digest
// then landed every other day and the hourly reminder drifted to ~25 hours.
// A day bucket makes each alert land once per day whatever the jitter.
export const startOfUtcDay = (now: number): Date => {
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  return day;
};

const sentTodayWhere = (now: number, receiverId: string, title: string, extra: Record<string, unknown> = {}) => ({
  receiverId, title, ...extra, createdAt: { gte: startOfUtcDay(now) },
});

// The recipients of an admin digest. The query names the role only and the two
// flags are decided here, because a Prisma predicate cannot match an admin row
// written before those columns existed - the connector will not return a
// document missing a required field, whatever the operator. See isActiveAdmin.
const findActiveAdmins = async (prisma: PrismaClient): Promise<{ id: string }[]> => {
  const admins = await prisma.users.findMany({
    where: ADMIN_ROLE_WHERE,
    select: { id: true, isDeleted: true, isBlocked: true },
  });
  return admins.filter(isActiveAdmin);
};

// A daily digest, not one notification per order. The total includes every
// matching order; the oldest twenty are samples, so growth cannot hide behind
// a fixed batch. No order or provider state is changed by this report.
//
// A soft-deleted order is counted and named like any other, because an order
// that still holds a payment intent is a person's problem whether or not the
// row can be opened. What it gets is a marker. The admin order list starts from
// { isDeleted: false } (controllers/order/orders.ts, getAdminOrders), so a
// soft-deleted row is not in it, and an operator who clicks through from this
// digest and searches the id finds nothing - which reads as "this order does
// not exist". The marker says otherwise, and says the id is all this digest has.
//
// The row the marker cannot reach: one written before orders.isDeleted existed.
// The connector fills the schema default on read, so this select returns false
// for a row whose field is absent or null. The marker does not fire, and the row
// is named bare while also missing from the admin list, because
// { isDeleted: false } cannot match a document that lacks the field. Nothing this
// select can see tells those rows from live ones. The fix is
// scripts/backfill-legacy-defaults.mjs, which sets the default on the rows it can
// set it on: absent or null, never true or false, and only where deletedAt is
// null as well. A row that carries deletedAt and lacks isDeleted is skipped on
// purpose, because writing false there would put a deleted order back into the
// admin list, so that row keeps both problems: it is named bare here and it still
// cannot be opened. Until it is run on a database, a flag-absent order is named
// bare here and cannot be opened from the order list. The comment on undeliveredCardWhere in
// ./lifecycle-alert-filters.ts records the same rows.
const SOFT_DELETED_ORDER_MARKER = '[soft-deleted: not in the order list]';

// The log is a parameter and not an import, for the same reason the two
// reconcile alerts take one: the caller holds the service logger and the specs
// hold a double. It is required, not optional, because the warning below is the
// only trace of a digest that was not written - a caller that could forget it
// would be back to a silent skip.
export const reportUnresolvedIntents = async (prisma: PrismaClient, log: any, now = Date.now()) => {
  const where = unresolvedIntentAgeWhere(now);
  const count = await prisma.orders.count({ where });
  if (!count) return 0;
  const orders = await prisma.orders.findMany({
    where, select: { id: true, paymentIntentId: true, isDeleted: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 20,
  });
  const named = orders
    .map((order: any) => `${order.id} (${order.paymentIntentId})${order.isDeleted === true ? ` ${SOFT_DELETED_ORDER_MARKER}` : ''}`)
    .join(', ');
  const softDeletedNamed = orders.filter((order: any) => order.isDeleted === true).length;
  const admins = await findActiveAdmins(prisma);
  // findActiveAdmins answers [] for two different situations - there is no admin
  // row at all, or every admin row is soft-deleted or blocked - and both mean
  // the same thing here: nobody who can act on this digest exists. Returning the
  // count as if it had been reported is the silent stop the reconcile alerts
  // were fixed for, so the line names the digest that was not written.
  if (admins.length === 0) {
    log.warning(
      `[order-lifecycle] ${UNRESOLVED_INTENT_ALERT_TITLE} was not written: no live admin account exists to receive it.`,
    );
  }
  for (const admin of admins) {
    const recent = await prisma.notifications.findFirst({
      where: sentTodayWhere(now, admin.id, UNRESOLVED_INTENT_ALERT_TITLE),
      select: { id: true },
    });
    if (recent) continue;
    await prisma.notifications.create({ data: {
      title: UNRESOLVED_INTENT_ALERT_TITLE,
      message: `${count} checkout order(s) still reference an unresolved payment intent at least 48 hours after creation. Check the provider and reconcile before changing or deleting anything. No order was changed. Oldest ${orders.length}: ${named}${softDeletedNamed > 0 ? ' An order marked soft-deleted is not in the order list and cannot be opened there; its payment intent id is the only reference this digest carries for it.' : ''}`,
      creatorId: admin.id, receiverId: admin.id, redirect_link: '/dashboard/orders',
    } });
  }
  return count;
};


export const CARD_DELIVERY_ALERT_TITLE = 'Paid card orders need delivery review';
export const CARD_DELIVERY_REMINDER_TITLE = 'Paid order awaiting delivery';

// Remind the seller from day 5, until the order ships (at most three times),
// and escalate from day 7. Never mark delivered,
// refund, or cancel automatically: age alone cannot prove what happened.
export const reportUndeliveredCardOrders = async (prisma: PrismaClient, log: any, now = Date.now()) => {
  const due = awaitingShipmentCardWhere(now);
  let cursor: string | undefined;
  let reminded = 0;
  // An order whose shop has no seller has nobody to remind. Skipping it is
  // right - there is no inbox to write to - but a skip with no line is an order
  // that gets no reminder and leaves no trace, so the ids are collected and
  // reported once per run rather than once per order.
  const unremindable: string[] = [];
  // Stable ID pagination, not a fixed oldest page which could starve new work.
  for (;;) {
    const orders = await prisma.orders.findMany({
      // The number is what the reminder names: it is what a seller reads out to support.
      where: due, select: { id: true, orderNumber: true, shop: { select: { sellerId: true } } },
      orderBy: { id: 'asc' }, take: 100,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const order of orders) {
      const sellerId = order.shop?.sellerId;
      if (!sellerId) {
        unremindable.push(order.id);
        continue;
      }
      const link = `/order/${order.id}`;
      const recent = await prisma.notifications.findFirst({
        where: sentTodayWhere(now, sellerId, CARD_DELIVERY_REMINDER_TITLE, { redirect_link: link }),
        select: { id: true },
      });
      if (recent) continue;
      // The status change is the normal exit (awaitingShipmentCardWhere stops
      // matching once the order ships or is cancelled). This cap is only the
      // backstop for an order that sits: it is not the design, and nobody
      // should read three as the intended number of reminders.
      const sentSoFar = await prisma.notifications.count({
        where: { receiverId: sellerId, title: CARD_DELIVERY_REMINDER_TITLE, redirect_link: link },
      });
      if (sentSoFar >= REMINDER_CAP) continue;
      await prisma.notifications.create({ data: {
        title: CARD_DELIVERY_REMINDER_TITLE,
        message: `Paid order ${orderReferenceOf(order)} is at least 5 days old and is not marked delivered. Check fulfillment and update the buyer. Do not mark delivered without evidence.`,
        creatorId: sellerId, receiverId: sellerId, redirect_link: link,
      } });
      reminded++;
    }
    if (orders.length < 100) break;
    cursor = orders[orders.length - 1].id;
  }
  if (unremindable.length > 0) {
    log.warning(
      `[order-lifecycle] ${unremindable.length} paid order(s) awaiting delivery have no shop to remind, so no reminder could be sent for them: ${unremindable.slice(0, 20).join(', ')}${unremindable.length > 20 ? ` and ${unremindable.length - 20} more` : ''}`,
    );
  }
  const where = undeliveredCardWhere(now, 7);
  const overdue = await prisma.orders.count({ where });
  if (overdue) {
    const admins = await findActiveAdmins(prisma);
    // The same seam as the intent digest: [] is no admin row or every admin
    // soft-deleted or blocked, and either way the escalation has nobody to go to.
    if (admins.length === 0) {
      log.warning(
        `[order-lifecycle] ${CARD_DELIVERY_ALERT_TITLE} was not written: no live admin account exists to receive it.`,
      );
    }
    for (const admin of admins) {
      const recent = await prisma.notifications.findFirst({
        where: sentTodayWhere(now, admin.id, CARD_DELIVERY_ALERT_TITLE),
        select: { id: true },
      });
      if (recent) continue;
      await prisma.notifications.create({ data: {
        title: CARD_DELIVERY_ALERT_TITLE,
        message: `${overdue} paid card order(s) are at least 7 days old and not marked delivered. Review fulfillment with the seller and buyer; use the order support actions if needed. No order was cancelled, refunded or marked delivered by this job.`,
        creatorId: admin.id, receiverId: admin.id, redirect_link: '/dashboard/orders',
      } });
    }
  }
  return { reminded, overdue };
};

export const COUPON_RECONCILE_ALERT_TITLE = 'Coupon usage reconcile stopped without writing';

// A run that stops on the ceiling records success with nothing written, every
// hour, in a log nobody reads. Since this job is the only thing that heals the
// counter drift, a silent stop is the failure that matters: the admin is told
// once an hour while it keeps stopping.
export const alertCouponReconcileStopped = async (db: any, log: any, message: string) => {
  try {
    // Through the client the job handed us, not the module's: the e2e flow runs
    // its own connection and has to see the row it wrote.
    const adminId = await adminRecipientId(db);
    if (!adminId) {
      log.warning(
        `[order-lifecycle] ${COUPON_RECONCILE_ALERT_TITLE} was not written: no admin account exists to receive it.`,
      );
      return;
    }
    const alreadyTold = await db.notifications.findFirst({
      where: {
        receiverId: adminId,
        title: COUPON_RECONCILE_ALERT_TITLE,
        createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (alreadyTold) return;
    await db.notifications.create({
      data: {
        title: COUPON_RECONCILE_ALERT_TITLE,
        message,
        creatorId: adminId,
        receiverId: adminId,
        redirect_link: `/dashboard/cron-jobs`,
      },
    });
    log.info(`[order-lifecycle] Told admin ${adminId}: ${COUPON_RECONCILE_ALERT_TITLE}.`);
  } catch (notifyError) {
    log.error(`[order-lifecycle] Could not alert the admin about the coupon usage reconcile: ${notifyError}`);
  }
};

export const STOCK_RECONCILE_ALERT_TITLE = 'Reserved stock reconcile stopped without writing';

// The coupon side alerts on a stop and the stock side only logged. That was
// defensible while a stop meant "the ceiling was hit and the backlog is being
// worked off"; now one group key the job cannot read stops every product's
// counter repair, and the only trace was a log line nobody reads. Same shape as
// the coupon alert, once an hour while it keeps stopping.
export const alertStockReconcileStopped = async (db: any, log: any, message: string) => {
  try {
    // The same rule as the coupon alert and the digests: the oldest admin who can
    // still act. A bare findFirst({ role: 'admin' }) answered with whichever
    // document Mongo returned first, which could be a soft-deleted admin whose
    // inbox the admin list no longer unions - the alert wrote, and nobody who
    // could act on it saw it.
    const adminId = await adminRecipientId(db);
    if (!adminId) {
      // No live admin to tell is not the same as nothing to say: a stock
      // reconcile that stopped needs someone to look, so the line is the trace.
      log.warning(
        `[order-lifecycle] ${STOCK_RECONCILE_ALERT_TITLE} was not written: no admin account exists to receive it.`,
      );
      return;
    }
    const alreadyTold = await db.notifications.findFirst({
      where: {
        receiverId: adminId,
        title: STOCK_RECONCILE_ALERT_TITLE,
        createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (alreadyTold) return;
    await db.notifications.create({
      data: {
        title: STOCK_RECONCILE_ALERT_TITLE,
        message,
        creatorId: adminId,
        receiverId: adminId,
        redirect_link: `/dashboard/cron-jobs`,
      },
    });
  } catch (notifyError) {
    log.error(`[order-lifecycle] Could not alert the admin about the reserved stock reconcile: ${notifyError}`);
  }
};


export const RECEIPT_REMINDER_FAILING_ALERT_TITLE = 'Receipt reminders are failing, so delivered orders are waiting';

// The subject carries the count, because the count is what tells a reader whether this is a new
// failure or the same one again. One order that keeps failing writes a notice every six hours
// until someone fixes it, and that is the notice working - but only if the reader can see it is
// the same one order. "1 delivered order was not asked" and "37 delivered orders were not asked"
// are different events, and a title that says neither makes every repeat look like the first.
export const receiptReminderFailingTitle = (count: number): string =>
  count === 1
    ? '1 delivered order was not asked whether it arrived'
    : `${count} delivered orders were not asked whether they arrived`;

// One notice per six hours, not one per run. The sweep runs hourly, and an alert per run for
// as long as a provider outage lasts is how a person learns to skip the one that matters. Six
// rather than twenty-four because the reminder is the only thing that asks the buyer: half a
// day of silence here is half a day of delivered orders nobody asked about.
export const RECEIPT_REMINDER_ALERT_WINDOW_SECONDS = 6 * 60 * 60;

// The key names the job, not an order. The failure is one fact about the sweep and a stranded
// order is a count inside it; a key per order would put one notification per stranded order in
// the same inbox, which is the hourly noise this claim exists to stop at a smaller size.
export const receiptReminderAlertKey = () => 'order-confirm-delivered:reminders-failing';

// How long the claim may take before the notice is written without it. See the call site.
export const CLAIM_TIMEOUT_MS = 2000;

const claimTimeout = (ms: number): Promise<never> =>
  new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`the claim did not answer within ${ms}ms`)), ms);
    // Unref'd so a claim that answers promptly does not leave a timer holding the process open.
    (timer as any).unref?.();
  });

// What the sweep's own run record cannot do: reach anyone.
//
// `trackedRun` records the run Failed whenever anything in it failed, and the admin cron page
// renders that badge with the counts inside it - so the failure is visible to whoever opens that
// page, and to nobody else. Nothing pushes it: jobRunOverdue is about lateness, the health route
// does not read job runs, and no digest or threshold consumes a Failed status. A reminder send
// that fails for every order - a provider outage, a bad key, a template a provider rejects - is
// therefore a sweep that asks nobody, hour after hour, with its whole trace on a page someone
// has to already be looking at.
//
// The ordering this alert assumes, and why it is the second cut and not the first: with the
// confirm gated on the sent stamp (receipt-confirm-step.ts), a failed send strands the order
// instead of confirming it, so what this shortens is a wait, not a loss. Before that gate the
// same failure confirmed orders nobody had asked about, and this notice would have been the only
// trace of money moving on a message that never arrived. The gate is the fix; this is what stops
// the wait from being silent.
//
// The client, the logger and the Redis handle are all parameters for the reason the two reconcile
// alerts take theirs: the job holds them, the specs hold doubles, and a module that reached for
// its own would open a connection pool in every test that imports it.
export const alertReceiptReminderFailures = async (
  db: any,
  log: any,
  redis: { set: (...args: any[]) => Promise<any>; del?: (...args: any[]) => Promise<any> },
  counts: { failed: number; failedSends: number; confirmedUnasked: number; stranded: string[] },
): Promise<boolean> => {
  // A run that handled everything says nothing. This is the common case, and it is why the
  // claim below is taken only after there is something to say.
  if (counts.failed === 0) return false;
  try {
    const adminId = await adminRecipientId(db);
    if (!adminId) {
      log.warning(
        `[order-lifecycle] ${RECEIPT_REMINDER_FAILING_ALERT_TITLE} was not written: no admin account exists to receive it.`,
      );
      // Deliberately before the claim: a run with nobody to tell must not spend the window, or
      // the first admin account created during an outage waits up to six hours to hear about it.
      return false;
    }
    let claimed = true;
    try {
      // Bounded, because this runs inside an hourly job that already holds the cron lock: an
      // ioredis command against a Redis that is refusing connections retries with backoff, and
      // waiting for it would stall the sweep - the run this alert is about - behind the notice
      // about the run. Two seconds is long enough for a healthy server and short enough that the
      // sweep keeps going; a claim that answers late is still held, which can cost one repeat.
      claimed = Boolean(
        await Promise.race([
          redis.set(receiptReminderAlertKey(), String(counts.failed), 'EX', RECEIPT_REMINDER_ALERT_WINDOW_SECONDS, 'NX'),
          claimTimeout(CLAIM_TIMEOUT_MS),
        ]),
      );
    } catch (claimError) {
      // No claim means the noise the claim exists to stop, not silence. An alert that can be lost
      // because Redis is down is the wrong trade for one whose whole subject is a failure nobody
      // heard about, so it is written anyway and the line says why it may repeat.
      log.warning(
        `[order-lifecycle] ${RECEIPT_REMINDER_FAILING_ALERT_TITLE}: the six-hour claim could not be taken (${claimError}), so the notice is written anyway and may repeat on the next run.`,
      );
    }
    if (!claimed) return false;
    const named = counts.stranded.slice(0, 20).join(', ');
    const more = counts.stranded.length > 20 ? ` and ${counts.stranded.length - 20} more` : '';
    // The two counts are named apart because they say different things. `failedSends` is the
    // reminder that never went out; `confirmedUnasked` is the order that confirmed with no
    // reminder ever sent, which the gate makes structurally zero - so a number above zero is the
    // gate having stopped reading the sent stamp, not a buyer who ignored a message.
    const message =
      `${counts.failed} delivered cash order(s) could not be handled by the receipt sweep in its last run, ` +
      `${counts.failedSends} of them because the reminder itself could not be sent. Those buyers have not been ` +
      `asked, so their orders are waiting to confirm instead of confirming. ` +
      `Confirmed with no reminder sent: ${counts.confirmedUnasked} - a number above zero means the confirm ` +
      `stopped reading the sent stamp. Waiting now: ${named}${more}. ` +
      `A send that fails for a whole page is one cause each time - a provider outage, a key, a rejected ` +
      `template - so check the notification path rather than the orders. No order was changed by this notice.`;
    try {
      await db.notifications.create({
        data: {
          // The count a reader sees in a list, and it is the sends: an order "was not asked" when
          // the send failed, while a run that failed for another reason is a different fact the body
          // names separately. The whole failure count in the subject would overstate what a buyer is
          // waiting on.
          title: receiptReminderFailingTitle(counts.failedSends),
          message,
          creatorId: adminId,
          receiverId: adminId,
          redirect_link: `/dashboard/orders`,
        },
      });
    } catch (notifyError) {
      // The claim would otherwise silence the next six hours on a write that never landed.
      try {
        await redis.del?.(receiptReminderAlertKey());
      } catch (releaseError) {
        log.warning(
          `[order-lifecycle] ${RECEIPT_REMINDER_FAILING_ALERT_TITLE}: the claim could not be released after a failed write (${releaseError}), so the next attempt waits for it to expire.`,
        );
      }
      log.error(`[order-lifecycle] Could not alert the admin about the receipt reminder failures: ${notifyError}`);
      return false;
    }
    log.info(`[order-lifecycle] Told admin ${adminId}: ${RECEIPT_REMINDER_FAILING_ALERT_TITLE}.`);
    return true;
  } catch (error) {
    log.error(`[order-lifecycle] Could not alert the admin about the receipt reminder failures: ${error}`);
    return false;
  }
};

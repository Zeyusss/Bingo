import { paymentMethodWordOf } from "@packages/utils/payment-copy";
import type { PrismaClient } from "@prisma/client";
import { formatDay } from "@packages/utils/date";
import { scheduleJob } from '@packages/libs/lifecycle';
import prisma from '@packages/libs/prisma';
import { sendEmail } from '@packages/mail';
import { createLogger } from '@packages/libs/logs/structured-logger';
import { acquireCronLock } from '@packages/libs/cron-lock';
import { recordJobRun } from '@packages/libs/job-runs';
import { giveUpWhere, stillOwed } from '../utils/order-notify-filters';
import { adminRecipient } from '@packages/libs/notify/admins';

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
export const MAX_ATTEMPTS = 5;
// Sessions per run, not rows: one checkout is one email, so the batch has to be
// chosen by session or a two-shop cart lands in two batches and mails twice.
const BATCH_SESSIONS = 25;
// One send can take as long as the SMTP socket timeout. The lease is longer
// than that, so a claimed group is only up for grabs again after the run that
// took it has finished or died.
const LEASE_MS = 3 * 60 * 1000;
// The tick is every two minutes. The lock only stops a second replica starting
// the same tick, so it must expire before the next one: a longer TTL turns the
// two-minute cadence into four. Exactly-once comes from the per-group claim
// below; this lock fails open when Redis is down and is not the guard.
const LOCK_MS = 110 * 1000;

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
  notifyAttempts: number | null;
  lastNotifyError?: string | null;
  items: { productId: string; quantity: number; price: number; selectedOptions?: any }[];
  // Written by a shop when it commits to a date. Nothing writes it yet (row 315),
  // so the confirmation treats it as optional rather than assuming a value.
  estimatedDeliveryAt?: Date | null;
};

export type NotifyDeps = {
  // The five delegates the sweep reads, named rather than the whole client: a dep that took
  // `PrismaClient` would refuse the tests' doubles, and one that took `any` proves nothing about
  // which members this module is allowed to touch.
  prisma: Pick<PrismaClient, "orders" | "notifications" | "products" | "shops" | "users">;
  sendEmail: typeof sendEmail;
  logger: Pick<ReturnType<typeof createLogger>, 'info' | 'warning' | 'error'>;
};

const orderIdOf = (group: OrderRow[]) => group[0].id;
const emptyResult = () => ({ groups: 0, sent: 0, failed: 0, exhausted: 0, skipped: 0 });

// The due read and the claim share their filter with the admin resend, in
// utils/order-notify-filters.ts: every optional column in it goes through
// unset(), and the clause shape is asserted in tests/unit/optional-column-filters
// .spec.ts. The first version of this query used a plain null and read nothing
// at all.
const dueWhere = stillOwed;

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

  const productIds = group.flatMap((order) => order.items.map((item) => item.productId));
  const products = await deps.prisma.products.findMany({
    where: { id: { in: productIds } },
    select: { id: true, title: true },
  });
  const titleById = new Map<string, string>(products.map((p: any) => [p.id, p.title]));

  // Who ships this order. The confirmation used to promise a delivery window the
  // platform cannot keep: each shop sends its own order, and no shop commits to a
  // date today. Naming the shops is the honest line, and it is what the buyer
  // needs to know anyway.
  const shopIds = [...new Set(group.map((order) => order.shopId))];
  const shops = shopIds.length
    ? await deps.prisma.shops.findMany({
        where: { id: { in: shopIds } },
        select: { id: true, name: true },
      })
    : [];
  const shopNames = shops.map((shop: any) => String(shop.name ?? "")).filter(Boolean);
  const shipsFromNote =
    shopNames.length === 1
      ? `This order ships from ${shopNames[0]}.`
      : shopNames.length > 1
        ? `Each shop sends its own delivery: ${shopNames.join(", ")}.`
        : "Each shop sends its own delivery.";

  // Only when every order in the message carries a date: a group can span shops,
  // and the earliest commitment is the one that would be wrong to quote. A date
  // has to be readable too - a column holding something no calendar can parse
  // would otherwise print "Invalid Date" where the promise goes, and a promise
  // line with nothing in it is worse than no promise line at all.
  const estimateTimes = group.map((order) =>
    order.estimatedDeliveryAt ? new Date(order.estimatedDeliveryAt).getTime() : NaN,
  );
  const quotedEstimate =
    estimateTimes.length > 0 && estimateTimes.every((time) => Number.isFinite(time))
      ? new Date(Math.max(...estimateTimes))
      : null;
  // formatDay, not toLocaleDateString with no zone: without a timeZone that call reads whatever
  // zone the server happens to be in, so the same promise printed a different day in the email
  // than on the order page and nobody could reproduce it.
  const estimatedDeliveryAt = quotedEstimate ? formatDay(quotedEstimate) : null;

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
      // The marketplace's day in one format, not the runtime's: an email is formatted once
      // and frozen for every recipient, and toLocaleDateString() with no argument answers
      // "12/14/2026" on this stack, which half the world reads as 12 April.
      orderDate: formatDay(new Date()),
      // The word, not the stored value: the template prints this verbatim, and the writers store a
      // channel now - a buyer would have read "Payment Method: cod".
      paymentMethod: paymentMethodWordOf(first.paymentMethod) ?? '',
      shippingAddress,
      couponCode: first.couponCode || null,
      subtotal,
      discountAmount,
      total: group.reduce((sum, order) => sum + order.total, 0),
      orderItems,
      orderTrackingUrl: `${userUiUrl}/order/${first.id}`,
      orderIds,
      trackingLinks: orderIds.map((id) => ({ id, url: `${userUiUrl}/order/${id}` })),
      // One of the two is always set: a date when a shop committed to one, and
      // otherwise the shops that ship it. The template promises no email and
      // quotes no window.
      estimatedDeliveryAt,
      shipsFromNote,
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

    const adminUser = await adminRecipient(deps.logger, deps.prisma);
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
      deps.logger.info(`[order-notify] Order ${orderId}: platform order alert written for admin ${adminUser.id}.`);
    } else {
      deps.logger.warning(
        `[order-notify] Order ${orderId}: the platform order alert was not written, because no admin account exists to receive it.`,
      );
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

// The retries are gone. A buyer who paid is owed a confirmation that will never
// be sent on its own, so it becomes something a person can see and finish
// rather than one more log line nobody reads.
// Mark the orders whose confirmation has just gone out.
//
// One retry, because the failure this exists for is a write that did not land: the mail
// has already been sent by the time this runs, so giving up on the first error is what
// turns a transient write failure into a second email to the buyer. A second failure is
// returned as a count rather than thrown, so the caller counts the group as sent and names
// the ids for a person instead of clearing the lease and re-mailing them.
const stampNotified = async (
  deps: NotifyDeps,
  ids: string[],
): Promise<{ count: number }> => {
  const write = () =>
    deps.prisma.orders.updateMany({
      where: { id: { in: ids } },
      data: { notifiedAt: new Date(), lastNotifyError: null, notifyLeaseUntil: null },
    });
  try {
    const first = await write();
    if (first.count === ids.length) return first;
    // Short without throwing: the ids are the whole claim, so this is a row that moved
    // or an id that appears twice in the group rather than a partial write. Retrying
    // costs one query and cannot make the count worse.
    const second = await write();
    return second.count > first.count ? second : first;
  } catch (firstError) {
    deps.logger.error(
      `[order-notify] Order ${ids[0]}: the confirmation was sent, but marking it notified failed (${firstError}); retrying once.`,
    );
    try {
      return await write();
    } catch (secondError) {
      deps.logger.error(
        `[order-notify] Order ${ids[0]}: the confirmation was sent and could not be marked notified after a retry (${secondError}). Orders ${ids.join(", ")} stay queued and will be mailed again; nothing else can record that this buyer was already sent the mail.`,
      );
      return { count: 0 };
    }
  }
};

const giveUp = async (
  deps: NotifyDeps,
  group: OrderRow[],
  attempts: number,
  now: Date,
): Promise<void> => {
  const ids = group.map((order) => order.id);
  const orderId = orderIdOf(group);
  const marked = await deps.prisma.orders.updateMany({
    where: giveUpWhere(ids, MAX_ATTEMPTS),
    data: { notifyAbandonedAt: now, notifyLeaseUntil: null },
  });
  if (marked.count === 0) {
    // An admin resent it between the read that decided to give up and this
    // write, so the attempts are back to 0 and the order is queued again. The
    // give-up does not apply, and nobody should be told it does.
    deps.logger.info(
      `[order-notify] Order ${orderId}: a resend cleared its attempts while the give-up was being written, so it stays queued.`,
    );
    return;
  }
  deps.logger.error(
    `[order-notify] Order ${orderId} (orders ${ids.join(', ')}) has failed ${attempts} times; it is no longer retried. Send its confirmation by hand.`,
  );
  try {
    const adminUser = await adminRecipient(deps.logger, deps.prisma);
    if (!adminUser) {
      deps.logger.warning(
        `[order-notify] Order ${orderId}: the notice that its confirmation could not be sent was not written, because no admin account exists to receive it.`,
      );
      return;
    }
    await deps.prisma.notifications.create({
      data: {
        title: 'Order confirmation could not be sent',
        // Says what a person can actually do. There is no "send it" control on
        // the order page: the admin action behind this notice is
        // POST /order/api/admin-resend-confirmation/:orderId, which puts the
        // order back in front of the sweep.
        message: `The buyer of order ${orderId} has paid and has not been sent a confirmation after ${attempts} attempts. Last error: ${group[0].lastNotifyError ?? 'unknown'}. Nothing retries it on its own. Either resend it from Orders (Resend confirmation), or send it from your own mail client using the order's items and total.`,
        creatorId: adminUser.id,
        receiverId: adminUser.id,
        redirect_link: `/dashboard/orders`,
      },
    });
    deps.logger.info(`[order-notify] Order ${orderId}: told admin ${adminUser.id} that its confirmation could not be sent.`);
  } catch (error) {
    deps.logger.error(
      `[order-notify] Could not raise an admin notification for order ${orderId} after ${attempts} failed attempts: ${error}`,
    );
  }
};

export const runOrderNotifications = async (deps: NotifyDeps) => {
  const now = new Date();
  const due = dueWhere(now);

  // Chosen by session first, then widened: every order of one checkout has to
  // travel in the same message, or a session split across the batch boundary
  // gets two emails naming different orders.
  const candidates = await deps.prisma.orders.findMany({
    where: due,
    orderBy: { notifyPendingAt: 'asc' },
    take: BATCH_SESSIONS * 10,
    select: { id: true, sessionId: true },
  });
  if (candidates.length === 0) return emptyResult();

  const sessionIds: string[] = [];
  const soloIds: string[] = [];
  const seen = new Set<string>();
  for (const row of candidates as { id: string; sessionId: string | null }[]) {
    const key = row.sessionId ?? row.id;
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.sessionId) sessionIds.push(row.sessionId);
    else soloIds.push(row.id);
    if (seen.size >= BATCH_SESSIONS) break;
  }

  const rows = await deps.prisma.orders.findMany({
    where: {
      ...due,
      OR: [
        ...(sessionIds.length ? [{ sessionId: { in: sessionIds } }] : []),
        ...(soloIds.length ? [{ id: { in: soloIds } }] : []),
      ],
    },
    include: { items: true },
  });

  const groups = new Map<string, OrderRow[]>();
  for (const order of rows as OrderRow[]) {
    const key = order.sessionId ?? order.id;
    const list = groups.get(key) ?? [];
    list.push(order);
    groups.set(key, list);
  }
  if (groups.size === 0) return emptyResult();

  let sent = 0;
  let failed = 0;
  let exhausted = 0;
  let skipped = 0;

  for (const group of groups.values()) {
    const ids = group.map((order) => order.id);
    const attemptsSoFar = Math.max(...group.map((order) => order.notifyAttempts ?? 0));

    // The cap is enforced here rather than as a query filter, so a row that
    // reached it without being marked (a crash between the two writes in an
    // older build) is still read and given up on instead of disappearing.
    if (attemptsSoFar >= MAX_ATTEMPTS) {
      await giveUp(deps, group, attemptsSoFar, now);
      exhausted += 1;
      continue;
    }

    // Claim before sending. Two replicas (or two overlapping runs) both reading
    // the same due row is normal; only the one that moves the lease wins, so
    // the buyer gets one email even when a batch is slower than the lock.
    // The same conditions as the read, so an order cancelled or refunded between
    // the read and the claim loses the claim and gets no confirmation.
    const claimed = await deps.prisma.orders.updateMany({
      where: { id: { in: ids }, ...stillOwed(now) },
      data: { notifyLeaseUntil: new Date(now.getTime() + LEASE_MS) },
    });
    if (claimed.count !== ids.length) {
      skipped += 1;
      continue;
    }

    // Send first, mark after. A process that dies between the two sends this
    // confirmation again once the lease runs out, and so does a send that timed
    // out but did deliver. Marking first would trade that duplicate for silently
    // losing the only confirmation a paying buyer gets, which is worse. The lease
    // bounds the duplicate to a crash in that window; no ordering removes it.
    try {
      const ok = await notifyGroup(deps, group);
      if (ok) {
        // The mail has gone, so this group is sent whatever the stamp does. The stamp
        // used to be a bare write inside this try: when it threw, the catch below
        // counted the group as failed, incremented the attempts and cleared the lease,
        // and the next run mailed the same buyer the same confirmation. The comment
        // above the send accepts that a crash between the send and the mark duplicates
        // once; a failed write after the send is the same duplicate reached without a
        // crash, and it is not a trade this job has to make (row 669's sibling).
        const stamped = await stampNotified(deps, ids);
        sent += 1;
        // The buyer has their confirmation. Whether the record says so is a second
        // question, and the count is the only answer to it: an order that was not
        // stamped stays queued, so once its lease runs out the sweep sends the same
        // confirmation to the same buyer again.
        if (stamped.count !== ids.length) {
          deps.logger.error(
            `[order-notify] Order ${orderIdOf(group)}: the confirmation was sent, but ${ids.length - stamped.count} of ${ids.length} orders were not marked notified. Those stay queued and are mailed again when their lease expires. Orders: ${ids.join(", ")}.`,
          );
        }
      } else {
        failed += 1;
        const attempts = attemptsSoFar + 1;
        const givingUp = attempts >= MAX_ATTEMPTS;
        const counted = await deps.prisma.orders.updateMany({
          where: { id: { in: ids } },
          data: {
            notifyAttempts: { increment: 1 },
            lastNotifyError: 'confirmation email did not send',
            notifyLeaseUntil: null,
          },
        });
        // The cap is only reached if the counter moved. giveUp() writes on a
        // notifyAttempts >= MAX_ATTEMPTS filter, so an increment that did not
        // land on every order leaves those rows below the cap: giveUp() would
        // match nothing and report that a resend cleared the attempts, and the
        // order would be retried past MAX_ATTEMPTS for ever. The count is what
        // separates the two, and each one is said out loud.
        if (counted.count !== ids.length) {
          deps.logger.error(
            `[order-notify] Order ${orderIdOf(group)}: this failed attempt was not counted on ${ids.length - counted.count} of ${ids.length} orders, so those will be retried past ${MAX_ATTEMPTS} attempts.`,
          );
        } else if (givingUp) {
          exhausted += 1;
          await giveUp(deps, group, attempts, new Date());
        }
      }
    } catch (error) {
      failed += 1;
      const attempts = attemptsSoFar + 1;
      const givingUp = attempts >= MAX_ATTEMPTS;
      const counted = await deps.prisma.orders
        .updateMany({
          where: { id: { in: ids } },
          data: {
            notifyAttempts: { increment: 1 },
            lastNotifyError: String(error).slice(0, 500),
            notifyLeaseUntil: null,
          },
        })
        // This write is the only record of the failure, and it runs on a path
        // that is already handling one error: a throw here would lose the log
        // line below as well, so it is reported rather than raised.
        .catch((countError: any) => {
          deps.logger.error(
            `[order-notify] Order ${orderIdOf(group)}: this failed attempt could not be recorded (${countError}), so it will be retried past ${MAX_ATTEMPTS} attempts.`,
          );
          return null;
        });
      deps.logger.error(`[order-notify] Order ${orderIdOf(group)} failed to notify: ${error}`);
      if (counted && counted.count !== ids.length) {
        deps.logger.error(
          `[order-notify] Order ${orderIdOf(group)}: this failed attempt was not counted on ${ids.length - counted.count} of ${ids.length} orders, so those will be retried past ${MAX_ATTEMPTS} attempts.`,
        );
      } else if (counted && givingUp) {
        exhausted += 1;
        await giveUp(deps, group, attempts, new Date());
      }
    }
  }

  return { groups: groups.size, sent, failed, exhausted, skipped };
};

// Every two minutes: a buyer waiting on a confirmation should not wait longer
// than that, and the work is a handful of reads when nothing is due.
// max-gap: 2m
export const orderNotificationsJob = scheduleJob('order-notifications', '*/2 * * * *', async () => {
  if (!(await acquireCronLock('order-notifications', LOCK_MS))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const result = await runOrderNotifications({ prisma, sendEmail, logger });
    if (result.sent > 0 || result.failed > 0 || result.exhausted > 0) {
      logger.info(`[order-notify] ${JSON.stringify(result)} in ${Date.now() - started}ms`);
    }
    // The status is the counts, not the absence of a throw. A sweep whose every group
    // failed does not throw: each group's failure is caught so the rest of the batch still
    // runs, so a constant Success here made a notification store that had been down for a
    // day read as a healthy job on the dashboard, with `successRate` at 100 because that
    // figure is computed from these statuses (row 669).
    //
    // The third state the dashboard shows is not this one and is not recorded here: a job
    // that did not run writes no record at all - the lock-held return above is deliberate -
    // and the reader answers Pending for a job with no run and Overdue from this job's own
    // expression against its last startedAt. So two words here plus the absence of a record
    // is the whole three-state model; a fourth word, or a health rule re-derived in the
    // reader, would be a second answer to one question.
    const failedRun = result.failed > 0;
    await recordJobRun('order_notifications', {
      status: failedRun ? 'Failed' : 'Success',
      startedAt,
      durationMs: Date.now() - started,
      // One line, so the detail view says how much of the batch failed and how much was
      // delivered without anyone opening the logs. A group that reaches MAX_ATTEMPTS is
      // marked notifyAbandonedAt and stops being due, so a permanently bad address reds
      // the run for at most five attempts and then clears itself.
      ...(failedRun
        ? {
            error: `${result.failed} of ${result.groups} groups failed to send (${result.sent} sent, ${result.exhausted} gave up)`,
          }
        : {}),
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

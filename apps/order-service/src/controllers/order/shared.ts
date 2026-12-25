import { Request } from "express";
import { hasRefundOnRecord } from "../../utils/refund-on-record";
import Stripe from "stripe";
import { stripeClientOptions } from "@packages/libs/stripe/client";
import prisma from "@packages/libs/prisma";
import { adminRecipient } from "@packages/libs/notify/admins";
import { REFUND_WAITING_TIME } from "../../utils/buyer-refund-copy";
import { refundLineFor } from "@packages/utils/refund-copy";
import { orderNumberOf } from "@packages/utils/order-number";
import { Prisma } from "@prisma/client";
import { sendEmail } from "@packages/mail";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { commitReservation, releaseReservation } from "../../utils/stock-reservation";
import { couponUsedCountIsAbsent, takeCouponUseWithoutTheCheck, takeFirstCouponUse } from "../../utils/coupon-data";
import { countHeldCouponUses, couponLimitRefusal, releaseCouponClaim, retakeCouponUse } from "../../utils/coupon-claim";
import { redemptionAlreadyRecorded, redemptionDedupeKey } from "../../utils/coupon-redemption";
import { caseHoldsTheMoney } from "../../utils/case-rules";
import { drainRefundObligationBySession } from "../../utils/refund-obligations";
import { appendRefundSettledIn, orderTotalMinor, recordRefundObligation, refundRecord, sameNumberAsRead, settledRefundRecord } from "../../utils/order-refund-record";
import { appendCloseRefundUnverifiedIn, hasProviderRefundRefusal, refundUnverifiedTransition } from "../../utils/order-refund-record";
import { closeReleasesStock, noteProviderRefundOwnedElsewhere, providerCloseNeedsNoRefundRecord, rowCarriesSomeoneElsesRecord, rowTheClaimMet } from "../../utils/provider-refund-owned-elsewhere";
import { syncSellerLedgerQuietly } from "../../utils/seller-ledger-write";
import { claimableOrderWhere } from "../../utils/order-claim-filters";
import { mergeUserAnalyticsAction } from "@packages/utils/user-analytics-actions";
import { recordOrderEvent, withOrderEvent } from "../../utils/order-events";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { isRedemptionDuplicate } from "@packages/utils/error-classification";
import { refundPromiseKey } from "@packages/utils/refund-promise-key";

export interface AuthenticatedRequest extends Request {
  user?: any;
}

// Pinned: an SDK bump must not migrate the API under every call site
// unreviewed. See packages/libs/stripe/api-version.ts.
export const stripe: Stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, stripeClientOptions());

export const logger = createLogger('order-service');

// Stripe waits about 20 seconds for a webhook before it retries, and a stalled
// SMTP server used to be able to hold one past that. A refund notice is a
// courtesy on top of the in-app notification, which is already written by the
// time the mail goes out, so the send gets a deadline instead of an open wait.
export const NOTICE_SEND_DEADLINE_MS = 8_000;
const withDeadline = async <T>(work: Promise<T>, ms: number): Promise<T | 'timeout'> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export class OutOfStockError extends Error {
  constructor(public readonly productId: string) {
    super(`Not enough stock for product ${productId}`);
    this.name = "OutOfStockError";
  }
}

// The code cannot be honoured at completion: its cap, or the buyer's own limit,
// was taken by a checkout that committed first. Nothing about the order has been
// written when this leaves completeOrders - the transaction rolls back - so the
// caller decides what a refusal means for money that has already moved. What
// must not happen is what used to happen: the order completing with a discount
// nobody counted.
export class CouponCapReachedError extends Error {
  constructor(
    public readonly couponCode: string,
    public readonly orderId: string,
    public readonly reason: "cap" | "per-user",
  ) {
    super(`Coupon ${couponCode} can no longer be applied to order ${orderId} (${reason})`);
    this.name = "CouponCapReachedError";
  }
}

// Everything that happens once an order is accepted (paid by card, or placed as
// cash on delivery): update the orders, take stock, record analytics, send the
// confirmation email and the notifications.
// Payment captured but the stock is gone: hand the money straight back and
// tell the buyer. The refund call is idempotent per checkout session, so a
// repeated webhook does not refund twice, and the buyer is told only by the
// run that actually closes the orders.
export const handlePaidOrderCannotComplete = async (details: {
  // Two ways a paid order cannot complete, and they are not the same news for
  // the buyer: the units ran out, or the discount code could no longer be
  // applied. Everything else - the refund, the close, the release, the notice -
  // is the same, so it lives here once.
  reason?: "out-of-stock" | "coupon-unavailable";
  // Out of stock only: the product the buyer is told about.
  productId?: string;
  couponCode?: string;
  sessionId: string;
  paymentReference: string;
  userId: string;
  // The webhook reaches this from two places: a session still pending, and a
  // session the lifecycle cron had already abandoned but Stripe charged
  // anyway. Looking only for pending_payment in the abandoned case found
  // nothing, so the money went back with no order closed, no refundStatus and
  // no word to the buyer.
  statuses?: string[];
}): Promise<"refunded" | "held" | "unread"> => {
  // Typed as the module's own shape, so the compiler sees the call below rather than an `any`: an
  // untyped require is how the cancel path came to pass `amountMinor` inside the order object, where
  // the send reads nothing at all and asked the provider for the order's whole total (row fixed in
  // #1956). What the call depends on is the one-argument shape: no options, and `total: 0`, which
  // processRefund reads as the whole intent - "A zero/unknown total means the call is for the whole
  // intent (the out-of-stock path closes the entire session on purpose)" - so a later edit that
  // moves a figure into the order object, or passes a total it means as money, is a type error here
  // rather than a silent over-refund.
  const { processRefund } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
  const statuses = details.statuses?.length ? details.statuses : ["pending_payment"];
  const couponUnavailable = details.reason === "coupon-unavailable";
  // The refund is idempotent per key, and the key names the reason so a session
  // that failed for both reasons cannot settle on the wrong one.
  const refundKey = couponUnavailable ? "coupon-unavailable" : "out-of-stock";
  const what = couponUnavailable
    ? `coupon ${details.couponCode ?? "(unknown)"} could not be applied`
    : `product ${details.productId}`;

  // What was owed, read before the orders are closed.
  const cancelled = await prisma.orders
    .findMany({
      where: { sessionId: details.sessionId, status: { in: statuses } },
      select: {
        id: true,
        total: true,
        status: true,
        // The order's own payment method, never an assumed one: a refund must
        // go back through the provider that took the money.
        paymentMethod: true,
        // A case that holds this order's money is the only path allowed to
        // refund it, so the freeze is read before anything is handed back.
        fundsFrozenAt: true,
        openCaseId: true,
        // The refund a case decision or the queue already wrote (row 583): read so a
        // refund of the whole payment is not sent over money that is dealt with.
        refundStatus: true,
        refundedMinor: true,
        // The marker the settled write increments from, read here so the write adds
        // what is left rather than re-stating the total.
        refundSettledMinor: true,
        refundOwedMinor: true,
        items: { select: { productId: true, quantity: true } },
      },
    })
    .catch(
      () =>
        [] as Array<{
          id: string;
          total: number;
          status?: string;
          paymentMethod?: string | null;
          fundsFrozenAt?: Date | null;
          openCaseId?: string | null;
          refundStatus?: string | null;
          refundedMinor?: number | null;
          // The same column the select above reads. The fallback is what the rows are typed as
          // when the read fails, and the pin reads the marker off the row, so the shape has to
          // carry it or the pin cannot compile.
          refundSettledMinor?: number | null;
          refundOwedMinor?: number | null;
          items?: Array<{ productId: string; quantity: number }>;
        }>,
    );
  const amount = cancelled.reduce(
    (sum, order) => sum + Number(order.total ?? 0),
    0,
  );

  // One refund covers the whole session, so a single held order stops the run:
  // refunding here would pay the buyer outside the case's key, and the case's
  // decision would pay again. Nothing is refunded and nothing is closed - the
  // case owns the money - and an admin is told, because the stock is still gone.
  const held = cancelled.filter((order) => caseHoldsTheMoney(order));
  if (held.length > 0) {
    const heldIds = held.map((order) => order.id);
    // The record that outlives Stripe's retries. A case can stay open longer
    // than the provider will redeliver, so the obligation is written here and
    // drained by the case's own decision, which is already the only place
    // allowed to spend this money. Upsert on sessionId: a redelivery writes the
    // same row instead of a second one. Nothing else in this branch writes, so
    // there is no second party for a transaction to be atomic with; what holds
    // instead is that the caller answers non-200 only after this returns, and a
    // throw here becomes a redelivery rather than a lost record.
    await prisma.refund_obligations.upsert({
      where: { sessionId: details.sessionId },
      create: {
        sessionId: details.sessionId,
        orderIds: heldIds,
        paymentReference: details.paymentReference,
        refundKey,
        amountMinor: Math.round(amount * 100),
        reason: refundKey,
      },
      update: {},
    });
    logger.error(
      `Payment captured but the order cannot complete (${refundKey}), and a case holds the money: ${what}, session ${details.sessionId}, order(s) ${heldIds.join(", ")}. Nothing was refunded or cancelled; the case decision owns the refund.`,
    );
    await tellAdminACaseHoldsTheRefund({
      orderIds: heldIds,
      sessionId: details.sessionId,
      productId: details.productId,
      couponCode: details.couponCode,
    });
    // Nothing was refunded and nothing was closed: the case owns the money.
    // The caller needs to know, or it marks the Stripe event processed and the
    // redelivery that would have revisited this session never comes.
    return "held";
  }

  // A refund obligation owns this session's money. The drain closed the session's
  // orders into refundStatus "pending", which the settle job pays one by one, and
  // a redelivery that ran the session-wide refund now would pay the whole intent
  // on top of those per-order refunds - and the intent refund carries
  // metadata.orderId "out-of-stock-<session>", which matches no order, so the
  // settle job would answer unattributable and put an order in front of a person
  // to pay a second time. So a row in any status is the answer here: ack, and
  // refund nothing. One rule, read before anything else touches the provider.
  let ownsTheMoney: { id: string; status: string } | null = null;
  try {
    ownsTheMoney = await prisma.refund_obligations.findUnique({
      where: { sessionId: details.sessionId },
      select: { id: true, status: true },
    });
  } catch (readError: any) {
    // The same choice this function already makes further down: a refund is not
    // sent on a guess about money that may already be back. A read that failed
    // cannot tell a row from no row, and "no row" is the answer that refunds the
    // whole intent - so it fails closed. "unread" means the caller answers 500
    // and Stripe redelivers, which is free; a second refund is not.
    logger.error(
      `Could not read the refund obligation for session ${details.sessionId}: ${readError?.message}. Nothing was refunded; the event is left for redelivery.`,
    );
    return "unread";
  }
  if (ownsTheMoney) {
    if (ownsTheMoney.status === "drained") {
      logger.info(
        `Payment captured but the order cannot complete (${refundKey}), and a drained refund obligation owns this session's money: ${what}, session ${details.sessionId}, payment ${details.paymentReference}, obligation ${ownsTheMoney.id}. Nothing was refunded again; the obligation and the settle job own this money.`,
      );
      return "refunded";
    }
    // The row is still held. That is only right while an order of the session is
    // still held too: a held row with no held order has lost its drain. The case
    // committed and cleared its mark before this delivery wrote the row, and no
    // decision is left to drain it - retries are finite and this path is the last
    // thing that will ever look at the session. So it is drained here, by the same
    // function the decision calls, in this request's own path.
    //
    // The answer decides the ack: a drain that ends drained or nothing_owed has
    // left nothing to close and nothing held, so the row is drained and the event
    // is acked - a 500 there would only burn retries on a session with no work in
    // it. Only a drain that answers held means another case still holds an order,
    // and its decision is the drain that will come, so that one is not acked.
    // In a transaction, because the drain is four statements: a claim, a close, a
    // still-held read and a stamp. Autocommitted one at a time, a throw between the
    // claim and the close leaves the obligation drained and the session's orders
    // still pending_payment - no refund queued, nothing left for the settle job to
    // select, and the next redelivery takes the drained branch and acks. That is
    // the stranded session this guard exists to prevent, arriving through the guard.
    const drainedNow = await prisma.$transaction((tx: Prisma.TransactionClient) =>
      drainRefundObligationBySession(tx, {
        sessionId: details.sessionId,
        now: new Date(),
      }),
    );
    if (drainedNow.outcome === "unrecognised_status") {
      // Row 1133. The obligation records a status the drain does not know, so it refused
      // rather than answering "nothing_owed". Acking here would retire the last thing that
      // looks at this session while nothing was closed or queued, so the event is left for
      // redelivery and the row is named for a person.
      logger.error(
        `Payment captured but the order cannot complete (${refundKey}), and the refund obligation records a status this drain does not know: ${what}, session ${details.sessionId}, payment ${details.paymentReference}, obligation ${ownsTheMoney.id}. Nothing was drained and nothing was refunded; the row needs a person before this session can be acked.`,
      );
      return "unread";
    }
    if (drainedNow.outcome === "held") {
      logger.info(
        `Payment captured but the order cannot complete (${refundKey}), and a refund obligation is still held for another case: ${what}, session ${details.sessionId}, payment ${details.paymentReference}, obligation ${ownsTheMoney.id}. Nothing was refunded again; that case's decision will drain it.`,
      );
      return "held";
    }
    logger.info(
      `Payment captured but the order cannot complete (${refundKey}), and the held refund obligation had no held order left: ${what}, session ${details.sessionId}, payment ${details.paymentReference}, obligation ${ownsTheMoney.id} is now ${drainedNow.outcome}. Its remaining orders are closed with their refund queued.`,
    );
    return "refunded";
  }

  // The order already records that its money went back: refundRecord writes
  // refundStatus and refundedMinor in the same run as the refund, below. The
  // query above cannot see that record, because it looks only at orders still
  // open, so a redelivery finds nothing to close and reaches the provider with a
  // total of 0. Read the session's orders whatever their status and treat the
  // session as settled when every one of them carries that record.
  //
  // This read is for observation only. The set of orders a refund may touch is
  // still the one the query above returned, so widening this one cannot widen
  // what gets refunded - the question asked of each row here is "has this one
  // settled", never "is this one refundable".
  const sessionOrders = await prisma.orders
    .findMany({
      where: { sessionId: details.sessionId },
      select: { id: true, total: true, refundStatus: true, refundedMinor: true },
    })
    .catch(
      () =>
        [] as Array<{
          id: string;
          total: number;
          refundStatus?: string | null;
          refundedMinor?: number | null;
        }>,
    );
  const settledEverywhere =
    sessionOrders.length > 0 &&
    // Only "refunded" counts. refundRecord writes refundedMinor for a refund the
    // provider has not settled too - it writes the full amount with status
    // "pending" - so an amount test would treat a failed refund as a settled one
    // and skip the retry that is supposed to recover it.
    sessionOrders.every((order) => order.refundStatus === "refunded");
  if (settledEverywhere) {
    logger.info(
      `Payment captured but the order cannot complete (${refundKey}), already settled on the order: ${what}, session ${details.sessionId}, payment ${details.paymentReference}. Every order on this session records its money as back, so nothing was refunded again.`,
    );
    return "refunded";
  }

  // An order of this session whose own record already shows a refund (row 583): a refunding
  // case decision writes refundStatus and the amounts and leaves the order in the status this
  // path selects, so the status filter does not keep it out. The refund below is of the whole
  // payment, so one such order stops it. Nothing is refunded and nothing is closed; the caller
  // gets "held" and does not ack, and an admin is told, because the money is a person's to settle.
  const onRecord = cancelled.filter((order) => hasRefundOnRecord(order));
  if (onRecord.length > 0) {
    const onRecordIds = onRecord.map((order) => order.id);
    logger.error(
      `Payment captured but the order cannot complete (${refundKey}), and order(s) ${onRecordIds.join(", ")} already carry a refund on their record: ${what}, session ${details.sessionId}, payment ${details.paymentReference}. Nothing was refunded and nothing was closed.`,
    );
    try {
      const admin = await adminRecipient(logger);
      if (admin) {
        await prisma.notifications.create({
          data: {
            title: "A payment would refund money already dealt with",
            message: `Payment ${details.paymentReference} on session ${details.sessionId} could not complete (${what}) and would be refunded in full, but order(s) ${onRecordIds.join(", ")} already record a refund. Nothing was refunded or cancelled here. Decide what is still owed to the buyer.`,
            creatorId: admin.id,
            receiverId: admin.id,
            redirect_link: "/dashboard/orders",
          },
        });
      }
    } catch (error: any) {
      logger.error(
        `Could not tell an admin about the refund on record for session ${details.sessionId}: ${error?.message || error}`,
      );
    }
    return "held";
  }

  // A redelivery more than a day later finds these orders already closed, so the
  // total below is 0 - which processRefund reads as the full intent - under an
  // idempotency key Stripe has expired by then. Stripe treats that as a new
  // refund and pays the buyer a second time (row 561). The provider already
  // knows the money is back, so read it before asking again, but only when there
  // is nothing left to close: that is the shape of a redelivery, and it keeps the
  // first delivery's path free of an extra API call.
  if (cancelled.length === 0) {
    let alreadyRefundedMinor = 0;
    let intentTotalMinor = 0;
    try {
      // The pinned SDK types the retrieve as a Response wrapper; the two fields
      // this reads are on the intent itself, which is what the API returns.
      const intent = (await stripe.paymentIntents.retrieve(
        details.paymentReference,
      )) as unknown as { amount?: number | null; amount_refunded?: number | null };
      alreadyRefundedMinor = Math.round(Number(intent.amount_refunded ?? 0));
      intentTotalMinor = Math.round(Number(intent.amount ?? 0));
    } catch (error: any) {
      // Fail closed: a refund is not sent on a guess about money that may
      // already be back. The redelivery is logged for an admin instead.
      logger.error(
        `Payment captured but the order cannot complete (${refundKey}), and the payment could not be read before refunding: ${what}, session ${details.sessionId}, payment ${details.paymentReference}. Nothing was refunded. ${error?.message ?? ""}`,
      );
      // Not "refunded": nothing was refunded, nothing was closed, and nothing
      // was queued. The caller must not ack this either, or the redelivery it
      // depends on never comes. A third state rather than "held" because the
      // reason is different and a reader should see which one it was.
      return "unread";
    }
    if (intentTotalMinor > 0 && alreadyRefundedMinor >= intentTotalMinor) {
      logger.info(
        `Payment captured but the order cannot complete (${refundKey}), already refunded: ${what}, session ${details.sessionId}, payment ${details.paymentReference}. ${alreadyRefundedMinor} of ${intentTotalMinor} minor units are back, so nothing was refunded again.`,
      );
      return "refunded";
    }
  }

  let refunded = false;
  // A refund the provider accepted but has not settled: the money is on its way, so
  // the buyer must not be told we could not confirm it. What this separates is that
  // state from every other refunded:false answer, not a throw from a return: a throw
  // and the two manual arms (Paymob, and a row with no paymentIntentId) all leave it
  // false, and only the throw arm's closing paragraph keeps the email's "could not
  // confirm" sentence: the manual arms close with "We could not send this refund back
  // automatically". The box tells the three apart - "Being processed" here, "Still owed"
  // on the manual arms, and "Not confirmed yet" on a throw, which establishes nothing
  // about whether a refund is moving.
  let refundPending = false;
  // A refund no machine will send: the Paymob arm and a row with no paymentIntentId
  // answer with manual, and a person has to move the money. The email must not say it is
  // being retried - and neither may the arm a throw leaves behind: a throw does not mean a
  // retry is running. Where nothing was sent the sweep does retry it on a backoff; where
  // the call threw after creating the refund the sweep finds it at the provider and stops.
  let refundManual = false;
  let refundUnverified = false;
  // The provider's own id for the refund this arm issued, when it named one. It goes into each
  // order's settled record so a refund the provider later fails can take its money back off the
  // marker; see the note where it is passed.
  let refundId: string | undefined;
  // The obligation before the send, for the window the claim below cannot cover: with nothing
  // written, a buyer's cancel reads this row as an unpaid order and closes it with no refund
  // recorded. See recordRefundObligation.
  const completionObligation = await recordRefundObligation(prisma, cancelled);
  try {
    const result = await processRefund({
      // A real order id, so a refund that reached Stripe before an error is found by the reconcile
      // job (refundAlreadyIssued matches on the orderId metadata) instead of being issued again.
      // The session-shaped id this used to carry named no order row, so no order-id match could
      // attribute the refund.
      //
      // The first choice is an order this refund closes. The fallback is the redelivery shape: the
      // query above looks only at orders still open, so a session whose orders are all closed
      // returns none there - but `sessionOrders` above read every order on the session whatever its
      // status, so an order row does exist, and when the session holds exactly one, naming it is
      // unambiguous. A multi-order session has no single order a whole-payment refund belongs to, and
      // naming one of them would attribute the money to an order it may not have paid for, so that
      // session keeps the session-shaped id - the same one this arm has always sent.
      id:
        cancelled[0]?.id ??
        (sessionOrders.length === 1 ? sessionOrders[0].id : `${refundKey}-${details.sessionId}`),
      // Read from the order: a payment taken by another provider must never be
      // sent to the Stripe refund API.
      paymentMethod: cancelled[0]?.paymentMethod ?? null,
      paymentIntentId: details.paymentReference,
      total: 0,
    }, {
      // The key this arm has always sent, named by the reason and the session rather than by the
      // order: this refund is the whole payment, which a legacy session can spread over several
      // orders. Naming it explicitly keeps the promise's key unchanged now that the id above is a
      // real order - a retry of an in-flight refund must carry the same key.
      idempotencyKey: refundPromiseKey(`${refundKey}-${details.sessionId}`, details.paymentReference, "whole-intent", 0),
    });
    refunded = result?.refunded === true;
    refundPending = result?.pending === true;
    refundManual = result?.manual === true;
    refundId = typeof result?.refundId === "string" ? result.refundId : undefined;
    logger.info(
      `Payment captured but the order cannot complete (${refundKey}), refund issued: ${what}, session ${details.sessionId}, payment ${details.paymentReference}, user ${details.userId}. ${result.message}`,
    );
  } catch (error: any) {
    refundUnverified = !hasProviderRefundRefusal(error);
    logger.error(
      `Payment captured but the order cannot complete (${refundKey}) and the refund failed: ${what}, session ${details.sessionId}, payment ${details.paymentReference}, user ${details.userId}. ${error?.message}`,
    );
  }

  // The provider refunds the settled record counts, and only where the refund is this order's
  // own money: the lower a failed refund runs subtracts the refund's own amount, so on a session
  // refund that covers several orders that amount is not one order's share and the id is left
  // off, with the reconciliation sweep as the backstop. On a one-order session the two figures
  // are the same refund and the id goes on.
  const refundIdsForRecord =
    cancelled.length === 1 && refundId ? [refundId] : undefined;
  // Durable record either way: the orders close as cancelled, and an unrefunded
  // one keeps refundStatus "pending", which the refund reconciliation job picks
  // up and escalates to an admin if it never settles.
  // Each order is claimed on its own current status so the run that closes it
  // is the run that releases its stock. A status-agnostic updateMany let the
  // lifecycle cron claim and release an order in between, and the release here
  // then landed a second time on another buyer's reservation.
  const releasedItems: Array<{ productId: string; quantity: number }> = [];
  let closedCount = 0;
  // The orders whose refund record this run wrote. A refund that settles here is
  // money that left the shop, so the seller's ledger is synced from the order's own
  // record in this same run instead of waiting for an unrelated event.
  const closedIds: string[] = [];
  for (const order of cancelled) {
    // A row with no status cannot be claimed safely: Prisma drops an undefined
    // field from a where clause, so the query would match on id alone and claim
    // whatever status the row has by then - the race the per-order claim exists
    // to close. Skipping it leaves the row for the reconciliation job.
    if (!order.status) continue;
    // The settled record this close writes, built once so the row and the log's append carry the
    // same figure. It is null when the provider has settled nothing, which is the one case where
    // there is no movement for the log to hear about.
    const settledForClose = refunded
      ? settledRefundRecord(order, new Date(), refundIdsForRecord)
      : null;
    const unverified = refundUnverified
      ? refundUnverifiedTransition(order.id, "completion-refused-close-unverified", null)
      : null;
    const closed = await withOrderEvent(
      prisma,
      {
        orderId: order.id,
        kind: "completion_refused",
        actorType: "system",
        discriminator: `refused:${details.paymentReference}`,
        data: { reason: what },
      },
      {
      where: {
        id: order.id,
        status: order.status,
        // The record this close would write is not its to write over a case's figure, so a row
        // that already carries one is refused. The settled write below increments the marker from
        // the value this read took, so the marker is pinned too: a refund landing between the read
        // and this write raises it alone, and an unpinned increment would land on a figure that
        // has already moved and overshoot.
        AND: [
          providerCloseNeedsNoRefundRecord(completionObligation.identity, order),
          sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null),
        ],
      },
      data: {
        status: "Cancelled",
        // The commit was refused and the provider has taken the money back, so the
        // marker goes with the status: a row that says the refund settled and cannot
        // say how much moved is refused as unprovable by a hand payout rather than
        // priced. See settledRefundRecord.
        ...(settledForClose ?? unverified?.data ?? refundRecord(refunded, order.total)),
        paymentIntentId: details.paymentReference,
      },
    },
      async (tx) => {
        // A close that settled nothing moved nothing, so there is no movement for the log to
        // record; the close itself still stands.
        if (unverified) return appendCloseRefundUnverifiedIn(tx, unverified);
        if (!settledForClose) return;
        await appendRefundSettledIn(tx, {
          orderId: order.id,
          markerBeforeMinor: Number(order.refundSettledMinor ?? 0),
          // Off the record this write spreads into the row, not off the row after the write:
          // the two have to be the same figure, and the increment the append records is this
          // one's.
          markerAfterMinor: settledForClose.refundSettledMinor,
          totalMinor: orderTotalMinor(order.total),
          refundIds: refundIdsForRecord,
        });
      },
    );
    if (closed.count !== 1) {
      // The order moved, or its refund record is one this run did not write and the claim above
      // refused it. Nothing is written over that figure, and the provider's refund goes on the log.
      //
      // The read above this loop returns "held" for a row a case owns - but it reads
      // `hasRefundOnRecord`, which does not see `refundSettledMinor`. A row carrying the settled
      // marker and no status passes it, is refused here, and would be refused in silence: the note
      // is the only thing that says the money went back and the row was left alone.
      const carrying = closed.count === 0 ? await rowTheClaimMet(order) : null;
      if (carrying && rowCarriesSomeoneElsesRecord(carrying, completionObligation.identity)) {
        await noteProviderRefundOwnedElsewhere({
          order: carrying,
          refunded,
          refundId: refundIdsForRecord?.[0] ?? refundId ?? null,
          eventId: details.paymentReference,
          arm: "completion-refused",
        });
      }
      continue;
    }
    closedCount += closed.count;
    closedIds.push(order.id);
    // The stock was reserved when the session was created and the commit is
    // what just failed, so a pending_payment order still holds its units. An
    // abandoned one gave them back when the cron closed it - and only a row this
    // run claimed releases them; see closeReleasesStock.
    if (closeReleasesStock(order)) {
      releasedItems.push(...(order.items ?? []));
    }
  }

  for (const orderId of closedIds) {
    await syncSellerLedgerQuietly(orderId, logger);
  }

  // A repeated webhook finds nothing left to close, so it does not write a
  // second notification or send a second email.
  if (closedCount === 0) return "refunded";

  // The session is over without a sale, so the use its checkout held goes back.
  // Nothing else gives it back on this path: the claim would sit against the
  // code's cap for every other buyer until it expired, and against the buyer's
  // own allowance with it. Releasing twice is harmless - the second call finds
  // no claim and moves no allowance.
  try {
    await releaseCouponClaim({ prisma, sessionId: details.sessionId });
  } catch (error: any) {
    logger.error(
      `Could not release the coupon claim of session ${details.sessionId} after a ${refundKey} refusal: ${error?.message || error}`,
    );
  }

  if (releasedItems.length > 0) {
    await releaseReservation({
      sessionId: details.sessionId,
      items: releasedItems,
      reason: `${refundKey}, session ${details.sessionId}`,
    });
  }

  await tellBuyerAboutTheRefund({
    userId: details.userId,
    productId: details.productId,
    couponCode: details.couponCode,
    orderIds: cancelled.map((order) => order.id),
    amount,
    refunded,
    refundPending,
    refundManual,
    ...(couponUnavailable
      ? { reason: "coupon-unavailable" as const, template: "order-coupon-unavailable-refund" }
      : {}),
  });
  return "refunded";
};

// The stock is gone and the money cannot be handed back from this path, because
// a case owns it. Someone has to know: the session otherwise looks like a
// settled refund while the buyer is still waiting on a decision.
const tellAdminACaseHoldsTheRefund = async (details: {
  orderIds: string[];
  sessionId: string;
  productId?: string;
  couponCode?: string;
}) => {
  try {
    const admin = await adminRecipient(logger);
    if (!admin) return;
    await prisma.notifications.create({
      data: {
        title: details.couponCode
          ? "A coupon refund is held by a case"
          : "An out-of-stock refund is held by a case",
        message: details.couponCode
          ? `Coupon ${details.couponCode} could no longer be applied after the buyer paid on session ${details.sessionId}, but order(s) ${details.orderIds.join(", ")} have a case holding the money. Nothing was refunded or cancelled here: the case's decision moves the money.`
          : `Product ${details.productId} ran out after the buyer paid on session ${details.sessionId}, but order(s) ${details.orderIds.join(", ")} have a case holding the money. Nothing was refunded or cancelled here: the case's decision moves the money.`,
        creatorId: admin.id,
        receiverId: admin.id,
        redirect_link: "/dashboard/orders",
      },
    });
  } catch (error: any) {
    logger.error(
      `Could not tell an admin that a case holds the refund for session ${details.sessionId}: ${error?.message || error}`,
    );
  }
};

// The buyer paid and is getting their money back, so they have to hear it from
// us: an in-app notification they see when they next open Bingo, and an email
// with the amount and what happens next.
export const tellBuyerAboutTheRefund = async (details: {
  userId: string;
  // Out of stock only: a coupon refusal has no product to name.
  productId?: string;
  orderIds: string[];
  amount: number;
  refunded: boolean;
  // The provider took the refund and has not settled it yet. refunded stays false,
  // and the email says the refund is being processed without the "we could not
  // confirm it" sentence.
  refundPending?: boolean;
  // A refund no machine will send: the Paymob arm and a row with no paymentIntentId
  // answer with manual, so a person has to move the money. The email says it has to
  // be finished by hand rather than promising a retry. A throw leaves it unset and
  // keeps the retry sentence, which is true of a throw.
  refundManual?: boolean;
  // A seller who cannot fulfil gets an apology, not a sold-out notice.
  template?: string;
  subject?: string;
  couponCode?: string;
  reason?: "out-of-stock" | "seller-unavailable" | "coupon-unavailable";
}) => {
  let productTitle = "One of the items in your order";
  if (details.productId) {
    try {
      const product = await prisma.products.findUnique({
        where: { id: details.productId },
        select: { title: true },
      });
      if (product?.title) productTitle = product.title;
    } catch {
      // The title is a nicety; the refund message still makes sense without it.
    }
  }

  const unavailable = details.reason === "seller-unavailable";
  const couponUnavailable = details.reason === "coupon-unavailable";
  const what = unavailable
    ? "The shop you ordered from can no longer sell on Bingo"
    : couponUnavailable
      ? "The discount code on your order could no longer be applied"
      : `${productTitle} sold out after you paid`;

  try {
    await prisma.notifications.create({
      data: {
        // One title for every arm. Both of the two it used to choose between claimed
        // more than the notice can show: "refund being confirmed" is false for a
        // refund a person has to send, and "cancelled and refunded" is false until the
        // money is back. The throw was the third case this comment used to name, and
        // that reading is gone: a throw does not establish that nothing was sent, the
        // sweep does keep confirming that row, and the email subject for it says
        // "refund being confirmed" for exactly that reason. A refund a person has to
        // send is the arm the phrase is really false on, because nothing sends it and
        // nothing will. What is true of every arm is that the order was cancelled; the
        // message says what happened to the money, and each arm's sentence is true of
        // that arm.
        title: "Your order was cancelled",
        message: details.refunded
          ? `${what}, so we cancelled the order and refunded ${details.amount.toFixed(2)} EGP. Card refunds usually arrive within ${REFUND_WAITING_TIME}.`
          : details.refundManual
            ? // A refund no machine will send: the sentence says the money is owed and
              // that a person pays it, and promises no confirmation because nothing
              // sends one. The amount is formatted - a raw number reaches a buyer as
              // 40.489999999999995 EGP.
              `${what}, so we cancelled the order. The ${details.amount.toFixed(2)} EGP refund is still owed, and our team pays these back by hand.`
            : // Pending means unconfirmed, and unconfirmed is not the same as on its
              // way: the same words have to be true of a Paymob row and a cash row,
              // and the deadline this used to carry was one the sweep cannot keep.
              `${what}, so we cancelled the order. The ${details.amount.toFixed(2)} EGP refund is not confirmed yet. We are still watching it, and if we cannot confirm it, our team takes it over.`,
        creatorId: details.userId,
        receiverId: details.userId,
        redirect_link: details.orderIds[0]
          ? `/order/${details.orderIds[0]}`
          : "/orders",
      },
    });
  } catch (error) {
    logger.error(
      `Could not notify user ${details.userId} that session ${details.orderIds.join(",")} was refunded: ${error}`,
    );
  }

  try {
    const buyer = await prisma.users.findUnique({
      where: { id: details.userId },
      select: { name: true, email: true },
    });
    if (!buyer?.email) return;

    const outcome = await withDeadline(
      sendEmail(
        buyer.email,
        // One subject per state a buyer can tell apart, and the subject is where the
        // state lives: a mail list shows the subject alone, while a notification is read
        // as a title with its message under it.
        //
        // This branch is "nothing is known", and it is reached by the throw and by any
        // answer that sets none of the three flags. processRefund's cash early return
        // leaves all three false, and no caller here passes a cash order today: the three
        // call sites are the replaced-session reclaim and the seller-unavailable arm in
        // orders.ts, and the out-of-stock and coupon arms through
        // handlePaidOrderCannotComplete in this file, each reached from a paid card or
        // wallet session. They are named by what they are rather than by line number,
        // because the numbers this comment used to carry had drifted three hundred lines.
        // It is worth knowing, because that shape would be indistinguishable from a throw
        // if it ever did reach the branch.
        // A throw does not establish that nothing was sent: a Stripe call that times out
        // after creating the refund throws too. So "not sent yet" was false on one of the
        // two shapes it named, and weaker than the truth on both, and "being confirmed" -
        // which this arm sent before the per-arm subjects - is what an unconfirmed row is.
        // Only the settled and manual arms say something different, because only those
        // two know what happened.
        details.subject ??
          (details.refunded
            ? "Your Bingo order was cancelled and refunded"
            : details.refundManual
              ? "Your Bingo order was cancelled, refund to be paid by hand"
              : "Your Bingo order was cancelled, refund being confirmed"),
        details.template ?? "order-out-of-stock-refund",
        {
          name: buyer.name || "there",
          product: productTitle,
          coupon: details.couponCode ?? null,
          orderIds: details.orderIds,
          amount: details.amount.toFixed(2),
          refunded: details.refunded,
          // The waiting-time sentence comes from the builder the order page uses, so
          // the email and the page cannot promise two different windows. The
          // instruction under it is the email's own line: it is an instruction, not
          // a promise about money, and it is true on every arm below.
          refundSentence: refundLineFor("refunded", "card", { moneyBack: details.refunded === true }),
          refundPending: details.refundPending === true,
          refundManual: details.refundManual === true,
          refundLine: details.refunded
            ? "Refunded to your card"
            : details.refundManual
              ? // The box must not say "Being processed" for a refund no machine has
                // touched: it reads "Refund: Still owed".
                "Still owed"
              : details.refundPending === true
                ? // The provider has the refund and it has not settled: it is moving.
                  "Being processed"
                : // A throw: nothing here establishes that a refund is moving. Where the
                  // call threw before anything was sent the sweep retries it later, and
                  // where it threw after creating the refund the sweep finds it at the
                  // provider, so the box says only what is certain - not confirmed yet.
                  "Not confirmed yet",
        },
      ),
      NOTICE_SEND_DEADLINE_MS,
    );
    if (outcome === "timeout") {
      logger.warning(
        `The refund email to user ${details.userId} did not finish within ${NOTICE_SEND_DEADLINE_MS}ms; the in-app notification is already written, so the buyer still hears it.`,
      );
    }
  } catch (error) {
    logger.error(
      `Could not email user ${details.userId} about the cancelled order (${details.reason ?? "out-of-stock"}): ${error}`,
    );
  }
};

// The buyer paid and is not getting a refund or a cancellation: the order's
// stock was released before the money landed, so it is neither completed nor
// refunded and a person decides between re-sourcing and refunding. The buyer
// still paid, and until this existed they heard nothing at all - the only trace
// was a stamp on a row they cannot see.
//
// What they can honestly be told is the part that is true: the payment went
// through, the order is being confirmed, and they will hear again either way.
// No date, no shipping promise, and no refund promised before anyone decided
// one. No channel it does not have either: an admin who refunds a stamped order
// goes through the settle paths, which write the in-app notice and send no email
// - so the copy says "we will let you know" and names no channel, rather than the
// "we will email you with your options" this notice used to promise.
// Same two channels as the refund notice, so a buyer who has paid always hears
// it the same way.
export const tellBuyerThePaymentIsBeingConfirmed = async (details: {
  userId: string;
  orderIds: string[];
  amount: number;
}) => {
  try {
    await prisma.notifications.create({
      data: {
        title: "Your payment went through - we are confirming your order",
        // The figure is the sum of the orders named here, which is not always
        // the buyer's whole payment: a session can complete one order and
        // strand another, and a notice that called this sum "your payment"
        // would contradict the buyer's bank statement. The label says what the
        // number is instead of what it is not.
        message: `We have received your payment. The ${details.amount.toFixed(2)} EGP for order(s) ${details.orderIds.map((id) => `#${id}`).join(", ")} is being confirmed: we will let you know as soon as it is confirmed, or what happens next if we cannot fulfil it.`,
        creatorId: details.userId,
        receiverId: details.userId,
        redirect_link: details.orderIds[0]
          ? `/order/${details.orderIds[0]}`
          : "/orders",
      },
    });
  } catch (error) {
    logger.error(
      `Could not notify user ${details.userId} that their payment for session orders ${details.orderIds.join(",")} is being confirmed: ${error}`,
    );
  }

  try {
    const buyer = await prisma.users.findUnique({
      where: { id: details.userId },
      select: { name: true, email: true },
    });
    if (!buyer?.email) return;

    const outcome = await withDeadline(
      sendEmail(
        buyer.email,
        "We have your payment - your Bingo order is being confirmed",
        "order-being-confirmed",
        {
          name: buyer.name || "there",
          orderIds: details.orderIds,
          amount: details.amount.toFixed(2),
        },
      ),
      NOTICE_SEND_DEADLINE_MS,
    );
    if (outcome === "timeout") {
      logger.warning(
        `The being-confirmed email to user ${details.userId} did not finish within ${NOTICE_SEND_DEADLINE_MS}ms; the in-app notification is already written, so the buyer still hears it.`,
      );
    }
  } catch (error) {
    logger.error(
      `Could not email user ${details.userId} that their order is being confirmed: ${error}`,
    );
  }
};

// Returns the orders that were completed. An order that was already handled
// is left out, and an empty list means there was nothing to do.
export const completeOrders = async (
  candidateOrders: Array<any>,
  user: { id: string; name: string; email: string },
  orderUpdate: Prisma.ordersUpdateInput,
  // The webhook reopens orders the lifecycle cron abandoned mid-payment; every
  // other path claims only orders still waiting for payment.
  claimFromStatuses: string[] = ["pending_payment"],
  // Only the admin action that clears a reconciliation stamp sets these.
  //   claimStampedOrder - let the claim through the stamp, which that caller
  //     clears in the same update.
  //   stockOnly - refuse rather than fall back to reservedStock. That action
  //     tells the admin the units were taken from what is available now, and the
  //     fallback would take another buyer's hold instead, so the sentence would
  //     be false. The webhook and COD callers keep the fallback: they are
  //     completing a payment that has already happened.
  options: { claimStampedOrder?: boolean; stockOnly?: boolean } = {},
) => {
  const userId = user.id;

    // One transaction: claim each order and take its stock, or change nothing.
    // Parallel confirms of the same cart can collide in Mongo with a write
    // conflict. That race is transient, so retry: the loser then finds the
    // order already claimed and leaves with nothing, which the caller turns
    // into a 409 instead of a 500.
    // The unique index on coupon_redemptions.dedupeKey (row 698). A duplicate key inside a
    // Mongo transaction aborts the whole transaction, so it cannot be caught where the row is
    // written - it surfaces here, at the boundary, which is where the retry already lives.
    // Retrying is the right answer rather than a workaround: the retry re-claims the order,
    // finds the winning row through redemptionAlreadyRecorded, and completes without counting
    // the use a second time. Without this the index would turn a silent duplicate into a failed
    // completion, which is worse than the duplicate it refuses.
    //
    // Measured against a real replica set, which is the only place the shape can be read: the
    // insert inside `$transaction` throws Prisma's P2002 with `meta.modelName`
    // "coupon_redemptions" and `meta.target` the index name, and the transaction is rolled back,
    // so the retry starts again from the order still waiting for payment. The raw E11000 arm
    // stays for the case Prisma does not model, where a command answers in the server's own
    // words.
    let orders: Array<any> = [];
    for (let attempt = 0; ; attempt++) {
      try {
        orders = await prisma.$transaction(async (tx) => {
        const done: Array<any> = [];

      // Coupons are counted once, here at the claim, so a repeated webhook or
      // a double click never burns an extra use.
      const couponCodes = [
        ...new Set(
          candidateOrders
            .map((order) => order.couponCode)
            .filter((code): code is string => Boolean(code)),
        ),
      ];
      const couponIdByCode = new Map<string, string>();
      // The claim-resolved ids are keyed by order, not by code. Two pending orders in one
      // batch can carry the same retired text after a delete and a recreate, and a code-keyed
      // map would let the last of them decide for both - charging the first order's use to a
      // coupon it never spent.
      const couponIdByOrder = new Map<string, string>();
      const unresolvedCodes: string[] = [];
      for (const code of couponCodes) {
        const row = await prisma.discount_codes.findUnique({
          where: { discountCode: code },
          select: { id: true },
        });
        if (row) couponIdByCode.set(code, row.id);
        else unresolvedCodes.push(code);
      }
      // A seller who retires a code renames its text to `deleted:<id>`, so an order placed
      // before that carries text no row answers to any more. The claim the checkout wrote is
      // the link that survives the rename: it is keyed by the order's session and holds the
      // coupon id, and it is the same row the delete counted - which is why a code an order
      // holds can only ever be retired, never deleted. Resolving through it keeps the use on
      // the code it was spent on. Without this the order claims with no coupon id, takes no
      // use, and the reconcile cannot repair it, because it counts redemption rows and this
      // order writes none.
      if (unresolvedCodes.length > 0) {
        const unresolved = new Set(unresolvedCodes);
        const sessionIds = [
          ...new Set(
            candidateOrders
              .filter(
                (order) =>
                  order.sessionId && order.couponCode && unresolved.has(String(order.couponCode)),
              )
              .map((order) => String(order.sessionId)),
          ),
        ];
        if (sessionIds.length > 0) {
          const claims = await prisma.coupon_claims.findMany({
            where: { sessionId: { in: sessionIds } },
            select: { sessionId: true, couponId: true },
          });
          const couponIdBySession = new Map(claims.map((claim) => [claim.sessionId, claim.couponId]));
          for (const order of candidateOrders) {
            const code = order.couponCode ? String(order.couponCode) : null;
            if (!code || !unresolved.has(code) || !order.sessionId) continue;
            const couponId = couponIdBySession.get(String(order.sessionId));
            if (couponId) couponIdByOrder.set(String(order.id), couponId);
          }
        }
      }

      for (const order of candidateOrders) {
        // Only an order that is still waiting for payment can be claimed, so a
        // repeated webhook or a double click does not take stock twice.
        const claim = await recordOrderEvent(
          tx,
          {
            orderId: order.id,
            // A cash order is completed into Pending, a card order into Paid: the
            // same call, two different facts, and the log says which.
            kind: (orderUpdate as any).status === "Pending" ? "cod_placed" : "payment_settled",
            actorType: "system",
            discriminator: "complete",
            data: { paymentMethod: (orderUpdate as any).paymentMethod ?? null },
          },
          {
          // A stamped order is waiting for a person, not for a completion - see
          // claimableOrderWhere for why the stamp's column needs unset().
          where: claimableOrderWhere(order.id, claimFromStatuses, options),
          data: orderUpdate as Prisma.ordersUpdateManyMutationInput,
        });
        if (claim.count === 0) {
          logger.info(`Order ${order.id} was already handled, skipping`);
          continue;
        }

        const couponId =
          (order.couponCode ? couponIdByCode.get(order.couponCode) : undefined) ??
          couponIdByOrder.get(String(order.id));
        // The identity of this order's use of the code. Two rows for one use are two uses
        // to everything that counts rows, and nothing in the schema refuses the second one
        // yet (row 698), so the key is written on the row and this read is the refusal
        // until the index that will refuse it arrives.
        const dedupeKey = couponId
          ? redemptionDedupeKey({
              couponId,
              userId: order.userId,
              orderId: order.id,
              sessionId: order.sessionId,
            })
          : null;
        const alreadyRedeemed =
          couponId && dedupeKey
            ? await redemptionAlreadyRecorded({
                tx,
                couponId,
                userId: order.userId,
                dedupeKey,
                orderId: order.id,
              })
            : false;
        if (alreadyRedeemed) {
          // The use is on record: an earlier completion wrote the row, and the counter and
          // the allowance were moved for it then. Take neither again - a second increment
          // is a use the code never spent - and consume this session's claim so the sweep
          // cannot hand the use back later. The request succeeds: the buyer has the
          // discount they already paid for.
          if (order.sessionId) {
            await tx.coupon_claims.deleteMany({ where: { sessionId: order.sessionId } });
          }
          logger.info(
            `Order ${order.id} already has a redemption row for coupon ${order.couponCode} (${couponId}), so its use was not counted again.`,
          );
        }
        if (couponId && dedupeKey && !alreadyRedeemed) {
          // Compare-and-set on the count read inside this transaction: the
          // cap was checked at session creation, but two checkouts can pass
          // that check together. Only one of them may take the last
          // redemption - the increment itself enforces the cap, so a lost
          // race cannot push the code past maxUses.
          //
          // heldForCode is 0 on purpose: this path counts redemptions and the
          // increment below is what enforces the cap, so a claim in flight is
          // not a use this check may refuse on.
          const coupon = await tx.discount_codes.findUnique({
            where: { id: couponId },
            select: { usedCount: true, maxUses: true, perUserLimit: true, deactivatedAt: true },
          });
          // The exemption from the two refusals below belongs to the row, not to how the order
          // found it. A retired row's cap gates nothing - no further order can resolve its
          // text - so refusing on it would refund a paid buyer over a ceiling nobody can reach
          // again. Reading that off the resolution path instead would be a claim about the
          // order rather than about the code, and would hand the exemption to any live row a
          // claim happened to name. The increment still runs either way: usedCount is what the
          // reconcile compares against redemption rows.
          const rowRetired = coupon?.deactivatedAt != null;
          const capReached =
            couponLimitRefusal({
              usedCount: coupon?.usedCount,
              heldForCode: 0,
              maxUses: coupon?.maxUses,
            }) === "cap";
          if (capReached && !rowRetired) {
            throw new CouponCapReachedError(order.couponCode, order.id, "cap");
          }
          let counted = false;
          let couponDataError = false;
          if (coupon) {
            // A row written before usedCount existed has no number on it, and the
            // compare-and-set cannot take its first use: Prisma reads the absent
            // field as 0, but `{ usedCount: 0 }` matches nothing, and there is no
            // number to increment either. So the first use is written by a raw
            // document write instead - one step, filter and write together - and
            // every later use goes through the conditional increment as before.
            //
            // The absence question is asked first, because `coupon.usedCount == null`
            // is never true for the row this branch exists for: Prisma hands back the
            // schema default, 0, so the compare-and-set used to be taken instead and
            // the repair below never ran on a real row. Measured against a replica
            // set, with the counter absent, the completion updated 0 rows and only
            // logged the data error.
            let counterAbsent = false;
            let absenceReadFailure: string | null = null;
            try {
              counterAbsent = await couponUsedCountIsAbsent(couponId, tx);
            } catch (error) {
              // The question went unanswered, and that is not the same fact as
              // "the counter is there". Answering false here is what told a buyer
              // whose coupon row predates the counter that the code was at its cap,
              // so an unanswerable check now reads as the data error it is.
              absenceReadFailure = String((error as Error)?.message ?? error);
            }
            if (counterAbsent) {
              // The first use, and the write that gives the row the counter every
              // later reader assumes. Its filter is `usedCount: null`, so of two
              // completions that both saw the absence exactly one writes, and the
              // loser takes the branch below.
              counted = await takeFirstCouponUse(tx, couponId);
              if (counted) {
                // A counter written inside a buyer's completion is worth a line of
                // its own: it is a repair, not an ordinary claim, and the row it
                // repaired should be findable afterwards.
                logger.info(
                  `Coupon ${couponId} (${order.couponCode}) had no usedCount on its row; its first use wrote one (order ${order.id}).`,
                );
              } else {
                // Another writer set the counter between the question and the write,
                // so the repair is not this completion's to take. That is not a cap
                // race either - the row has a counter now and the code is nowhere
                // near its cap - so take the ordinary guarded increment against the
                // value that writer left, which is the same compare-and-set every
                // other completion uses. If that loses too, the count moved a second
                // time, and the block below reads it again and decides between the
                // cap and the use rather than refusing the buyer on a race.
                const fresh = await tx.discount_codes.findUnique({
                  where: { id: couponId },
                  select: { usedCount: true },
                });
                counted =
                  fresh?.usedCount != null &&
                  (
                    await tx.discount_codes.updateMany({
                      where: { id: couponId, usedCount: fresh.usedCount },
                      data: { usedCount: { increment: 1 } },
                    })
                  ).count === 1;
              }
            } else {
              counted =
                (
                  await tx.discount_codes.updateMany({
                    where: { id: couponId, usedCount: coupon.usedCount },
                    data: { usedCount: { increment: 1 } },
                  })
                ).count === 1;
            }
            if (!counted && (counterAbsent || absenceReadFailure)) {
              // The absence question went unanswered, and the compare-and-set that
              // followed matched nothing. Not a usage cap on either shape, and the
              // one thing this must never be is "discount honoured, nothing
              // counted": the buyer paid a discounted total and the order completes
              // with it, so a use nobody recorded is money out with no record.
              //
              // Refusing here instead was the other candidate and it is worse. The
              // money is already taken, so a refusal refunds a buyer whose code is
              // very likely fine, and a failure that lasts an hour refunds every
              // buyer of that code for an hour - a bookkeeping fault turned into a
              // code nobody can buy with. Counting without the guard costs at most
              // one use over the cap in the instant two writers collide, and that
              // number is on the row for a person to see.
              //
              // The cap is the one refusal this block makes, and only when the count
              // it reads says the code is at its ceiling: that refusal is the same
              // one every other completion is subject to, and the caller refunds the
              // session and tells the buyer why.
              const recovered = await takeCouponUseWithoutTheCheck(tx, couponId);
              if (recovered === "cap") {
                throw new CouponCapReachedError(order.couponCode, order.id, "cap");
              }
              if (recovered === "counted") {
                counted = true;
                logger.warning(
                  `Coupon ${couponId} (${order.couponCode}) could not be checked for a missing usedCount (${absenceReadFailure ?? "the row carries none"}), and the guarded increment that followed matched nothing, so its use was counted without the guard (order ${order.id}). The count can be one above the code's redemption rows if another writer incremented in the same instant; the redemption this completion writes is the one to check it against.`,
                );
              } else {
                couponDataError = true;
                // Two different faults, and the head of the line has to name the one
                // that happened: a row with no counter is the backfill's, and a
                // counter that could not be read is not. The backfill advice belongs
                // only in the first.
                logger.error(
                  counterAbsent
                    ? `Coupon ${couponId} (${order.couponCode}) has no usedCount on its row, so redeeming it updated 0 rows (order ${order.id}). This is a data error, not a usage cap: run scripts/backfill-legacy-defaults.mjs. The discount was honored but not counted.`
                    : `Coupon ${couponId} (${order.couponCode}) could not be counted: the check for a missing usedCount did not answer (${absenceReadFailure}), and every write that would have counted the use matched nothing (order ${order.id}). This is not a usage cap and not a missing counter - the row's count moved, or could not be written, under this completion. The discount was honored and no redemption row was written, so the count is short by one and this order's coupon use needs reconciling by hand.`,
                );
              }
            }
          }
          if (counted && coupon?.perUserLimit != null && !rowRetired) {
            // Per-user re-check inside the claim transaction: the check at
            // session creation is advisory. Concurrent checkouts with the
            // same code serialize on the coupon document write above, so the
            // loser of that race retries and sees this redemption committed.
            // The same definition of a held use every other reader answers from
            // (coupon-claim.ts:8-12): redemptions plus the claims the buyer's
            // other checkouts hold. Counting redemptions alone let a buyer with
            // the last use claimed in another checkout complete this one too, so
            // the limit was exceeded by exactly the checkouts that ran at once.
            //
            // The order's own session is excluded, and that exclusion is the
            // whole reason this is not a plain count: the claim this transaction
            // is converting is still live here - it is deleted at :765 and the
            // redemption written at :768, both below - so counting it would
            // refuse the buyer's own last legitimate use at completion. It is the
            // same exclusion admission takes (coupon-claim.ts:303-305).
            const mine = await countHeldCouponUses({
              prisma: tx,
              couponId,
              userId,
              ownSessions: order.sessionId ? [order.sessionId] : [],
            });
            if (couponLimitRefusal({ usedByBuyer: mine, perUserLimit: coupon.perUserLimit }) === "per-user") {
              // The same refusal as the cap: the discount is not honoured, so
              // the order does not complete with it. The increment above is
              // undone by the rollback, not by a second write here.
              throw new CouponCapReachedError(order.couponCode, order.id, "per-user");
            }
          }
          if (counted) {
            // The checkout held a use for this session; the money arrived, so
            // the claim becomes the redemption. Same transaction, so there is no
            // moment when both exist and the buyer is never counted twice.
            const removedClaim = order.sessionId
              ? await tx.coupon_claims.deleteMany({ where: { sessionId: order.sessionId } })
              : null;
            await tx.coupon_redemptions.create({
              data: { couponId, userId: order.userId, orderId: order.id, dedupeKey },
            });
            if (removedClaim && Number(removedClaim.count ?? 0) === 0) {
              // The claim was already gone. Its session expired, the sweep
              // removed the row and handed its use back, and the money landed
              // after that - so the delete above removed nothing and the
              // redemption below is a use the ledger never counted. The buyer
              // did receive the discount, so take the use again: every
              // redemption consumed exactly one use whether its claim was live
              // or already returned. Without this the count stays low for good,
              // because the seed only runs when the document does not exist and
              // this buyer's does.
              await retakeCouponUse({ prisma: tx, couponId, userId });
            }
          } else if (!couponDataError) {
            // Not a data error and not counted: the compare-and-set lost, which
            // means another writer moved this code's count in the same instant.
            // The use is not ours to take, so the discount is not ours to give.
            throw new CouponCapReachedError(order.couponCode, order.id, "cap");
          }
        }

        // The checkout session reserved this stock when it was created, so
        // completing the order converts its own reservation into the sale and
        // leaves available stock alone. Only this order's lines are committed:
        // a multi-shop cart completes shop by shop, and committing the whole
        // session would mark the other shop's hold sold.
        const committedProductIds = order.sessionId
          ? await commitReservation(tx, {
              sessionId: order.sessionId,
              orderId: order.id,
              items: order.items,
            })
          : [];
        const committed = new Set(committedProductIds);

        for (const item of order.items) {
          if (committed.has(item.productId)) continue;
          // No reservation row for this line: a session from before the table
          // existed, or one whose counter had nothing left to convert. Take
          // the units the old way, and only while enough are left.
          //
          // Stock first, reservedStock only when stock is short. An abandoned
          // order can still be paid, and the sweep released its hold when it
          // abandoned it, so those units are back in stock. Taking from
          // reservedStock first would spend another buyer's hold and, when no
          // row stood behind it, leave units stranded in reservedStock with
          // nothing to release them.
          const taken = await tx.products.updateMany({
            where: { id: item.productId, stock: { gte: item.quantity } },
            data: {
              stock: { decrement: item.quantity },
              totalSales: { increment: item.quantity },
            },
          });
          if (taken.count === 0) {
            // This caller promised the units came from available stock; it does
            // not get to spend another buyer's hold to keep the promise.
            if (options.stockOnly) {
              throw new OutOfStockError(item.productId);
            }
            const converted = await tx.products.updateMany({
              where: {
                id: item.productId,
                reservedStock: { gte: item.quantity },
              },
              data: {
                reservedStock: { decrement: item.quantity },
                totalSales: { increment: item.quantity },
              },
            });
            if (converted.count === 0) {
              throw new OutOfStockError(item.productId);
            }
          }
        }

        logger.info(`Order marked as paid: ${order.id} for shop: ${order.shopId}`);
        done.push(order);
      }

        // Bought items leave the cart in the same transaction, so a completed
        // checkout never leaves the products it just bought sitting in the
        // buyer's cart. Only what was actually bought comes out: a buyer with
        // three of a product in the cart who checks out one keeps the other
        // two, where deleting the row would silently empty their cart of the
        // units they still want.
        // Keyed by the line, not the product: a buyer can hold the same shirt
        // in M and L, and both are cart rows of one product id. Keying by
        // product took the total bought off every row of that product, so
        // buying M also decremented L, or deleted it.
        const lineKey = (productId: string, variantKey: string | null | undefined) =>
          `${productId}|${variantKey ?? ""}`;
        const boughtByLine = new Map<string, number>();
        for (const order of done) {
          for (const item of order.items ?? []) {
            const key = lineKey(item.productId, item.variantKey);
            boughtByLine.set(key, (boughtByLine.get(key) ?? 0) + item.quantity);
          }
        }
        if (boughtByLine.size > 0) {
          const boughtProductIds = [
            ...new Set([...boughtByLine.keys()].map((key) => key.split("|")[0])),
          ];
          const cartRows = await tx.cart_items.findMany({
            where: { userId, productId: { in: boughtProductIds } },
            select: { id: true, productId: true, quantity: true, variantKey: true },
          });
          for (const row of cartRows) {
            // An order line placed before variants existed has no variantKey,
            // and matches the option-less cart row (""). That is deliberate.
            const quantityBought =
              boughtByLine.get(lineKey(row.productId, row.variantKey)) ?? 0;
            if (quantityBought === 0) continue;
            if (row.quantity <= quantityBought) {
              await tx.cart_items.delete({ where: { id: row.id } });
            } else {
              await tx.cart_items.update({
                where: { id: row.id },
                data: { quantity: { decrement: quantityBought } },
              });
            }
          }
        }

        // The buyer's confirmation and the sellers' alerts are owed from the
        // moment this commits, but they are sent by a job, not inline here. The
        // marker goes in the same transaction as the claim: if the process dies
        // after this, the obligation still exists and the job sends it.
        await tx.orders.updateMany({
          where: { id: { in: done.map((order: any) => order.id) } },
          data: { notifyPendingAt: new Date() },
        });

        return done;
        });
        break;
      } catch (e) {
        if (e instanceof OutOfStockError) throw e;
        if ((!isWriteConflict(e) && !isRedemptionDuplicate(e)) || attempt === 4) throw e;
        // Two parallel confirms that retry at once collide again in lockstep
        // (one flows run answered 500 after three immediate retries). A short
        // randomized wait breaks that tie.
        await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 60 * (attempt + 1)));
      }
    }

    if (orders.length === 0) return [];

    // Analytics are best effort. A failure here must not undo a placed order.
    for (const order of orders) {
      for (const item of order.items) {
        const { productId, quantity } = item;
        try {
          await prisma.productAnalytics.upsert({
            where: { productId },
            create: {
              productId,
              shopId: order.shopId,
              purchases: quantity,
              lastViewedAt: new Date(),
            },
            update: {
              purchases: { increment: quantity },
            },
          });

          // The purchase joins the buyer's action history through the same
          // compare-and-swap the storefront beacon uses (row 576). This used to
          // read the array, append in memory and write the whole array back, so an
          // event that landed between the read and this write was overwritten -
          // and nothing retried it, because the order had already been reported
          // placed. Both writers now send the same guard.
          await mergeUserAnalyticsAction(prisma, {
            userId,
            action: {
              action: "purchase",
              productId,
              shopId: order.shopId,
              source: "order",
            },
          });
        } catch (analyticsError) {
          logger.error(`Analytics failed for order ${order.id}: ${analyticsError}`);
        }
      }
    }

    const orderId = orders[0].id;
    // The confirmation email and the sellers' and admin's alerts are owed from
    // the claim, and the job that sweeps `notifyPendingAt` sends them. Only the
    // buyer's in-app notification stays here: it is a local write with nothing
    // external to wait on, and the buyer lands on the order page expecting it.
    try {
      const adminUser = await adminRecipient(logger);

      // The buyer reads this and then reads it out - to support, to the seller, to
      // whoever asks which order they mean. The short number is the part they can say;
      // the hex stays in the redirect, which is what actually loads the page. A row with
      // no number (written before the column existed, or by a fixture) keeps the old
      // sentence rather than printing a blank one.
      const orderNumber = orderNumberOf(orders[0]);
      const placedSentence = orderNumber
        ? `Your order has been placed successfully and is being processed. Order ${orderNumber}`
        : `Your order has been placed successfully and is being processed. Order ID: ${orderId}`;
      await prisma.notifications.create({
        data: {
          title: "Order Placed Successfully",
          message: placedSentence,
          creatorId: adminUser?.id || userId,
          receiverId: userId,
          redirect_link: `/order/${orderId}`,
        },
      });
    } catch (notificationError) {
      console.error("Error creating notifications:", notificationError);
    }


    return orders;
};

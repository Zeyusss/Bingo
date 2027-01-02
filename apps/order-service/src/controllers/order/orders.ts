import { isRefundState, stateOf } from "@packages/utils/refund-in-flight";
import { paymentMethodWordOf } from "@packages/utils/payment-copy";
import { NextFunction, Request, Response } from "express";
import Stripe from "stripe";
import type { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { RELEASE_IF_OURS } from "@packages/libs/cron-lock";
import redis from "@packages/libs/redis";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { formatEgp } from "@packages/utils/currency";
import { MARKETPLACE_TIME_ZONE, dayBoundsIn } from "@packages/utils/day-window";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";
import { formatDay } from "@packages/utils/date";
import { isCancellableDeliveryStatus, isCancellableDeliveryStatusByOperator } from "@packages/utils/delivery-status";
import {
  cancelledInLogRefusesCancel,
  isSendableRefundMinor,
  nothingLeftToSend,
  refundStateRefusesCancel,
} from "@packages/utils/cancel-refusal";
import { cancelledAfterPaymentStampWhere } from "../../utils/cancelled-after-payment";
import { refundOnRecordRefusal } from "../../utils/order-cancel-refund-on-record";
import { refundPromiseKey } from "@packages/utils/refund-promise-key";
import {
  ORDER_REFUND_UNATTRIBUTED_MESSAGE_SEVERAL_CASES,
  orderRefundUnattributedElsewhereCaseMessage,
  orderRefundUnattributedMessage,
} from "../../utils/case-decision";
import { orderReferenceOf } from "@packages/utils/order-number";
import { appendCloseRefundUnverifiedIn, hasProviderRefundRefusal, refundUnverifiedTransition } from "../../utils/order-refund-record";
import { refundableFrom } from "../../utils/settle-pending-refund";
import { orderHasLiveDispute } from "../../utils/live-dispute";
import { closeReleasesStock, noteProviderRefundOwnedElsewhere, providerCloseNeedsNoRefundRecord, rowCarriesSomeoneElsesRecord, rowTheClaimMet } from "../../utils/provider-refund-owned-elsewhere";
import { standingDecisionRefusal } from "../../utils/order-cancel-decision";
import {
  cancelClaimReleaseArms,
  cancelClaimReleaseData,
  revertedCancelDebtArms,
  cancelOrderClaim,
  cancelRefundPriceArms,
  cancelSafetyArms,
  refundCapThisCancelQueues,
} from "../../utils/order-cancel";
import prisma from "@packages/libs/prisma";
import { adminRecipient } from "@packages/libs/notify/admins";
import {
  CANCELLED_AFTER_PAYMENT_REASON,
  DEFAULT_RECONCILIATION_REASON,
  LOST_CLAIM_RECONCILIATION_REASON,
} from "@packages/utils/reconciliation-reason";
import { DELIVERY_STATUSES, isDeliveryStatus } from "@packages/utils/delivery-status";
import { NET_MONEY_SELECT, ORDER_STATUSES, countsAsSale, isOrderStatus, refundPayoutPrice } from "@packages/utils/order-status";
import { refundSweepStoppedBy } from "@packages/utils/refund-sweep";
import { uncollectedCodCloseAnswer, uncollectedCodCloseRefusal } from "../../utils/uncollected-cod-close";
import { orderMoneyOf } from "@packages/utils/order-money";
import {
  orderStageOf,
  orderStateForScreen,
  projectionIsCurrent,
  type StoredOrderEvent,
} from "@packages/utils/order-state";
import {
  cancellationForHeadline,
  HEADLINE_CASE_SELECT,
  HEADLINE_CASH_ENTRY,
  readHeadlineForOrder,
  storedHeadlineEvent,
} from "../../utils/order-headline";

/**
 * A headline case row as the readers below project it: the four fields the card reads, plus the
 * id the hand-payout lookup names the case by (the admin's read asks for it; the buyer's does
 * not). The rows now arrive from `order-case-rows`, which answers whole parsed documents, so the
 * projection is done here with `pickFields` and this is the type it produces.
 */
type HeadlineCaseRow = {
  id?: string;
  // The key the row was matched on, as the accessor answers it: `$oid` decoded to a string, so
  // this is a string whichever type the stored column holds.
  orderId: string;
  refundStatus: string | null;
  decisionOutcome: string | null;
  decidedAt: Date | null;
  reasonCode: string | null;
};
import { ORDER_HEADLINE_UNAVAILABLE } from "@packages/utils/order-headline";
import { readBuyerOrderSupport, widestReturnWindowDays } from "../../utils/order-support";
import { handPayoutRecordedForCase } from "../../utils/case-hand-payout";
import {
  stringKeyedOrderIds,
  stringKeyedOrderIdsFor,
  withBothTypeScope,
  withShopScope,
} from "@packages/utils/shop-scoped-orders";
import { EMPTY_BUYER_SUPPORT, type BuyerOrderSupport } from "@packages/utils/order-support";
import { caseRefundCloseReasonOf } from "@packages/utils/case-refund-close-reason";
import { REFUND_STATES } from "@packages/utils/refund-copy";
import { refundWordInsteadOfPaid } from "@packages/utils/refund-status";
import { operatorRefundCaveatOf, PROVIDER_REFUSED_REFUND_OPERATOR_LINE } from "@packages/utils/operator-refund-copy";
import {
  orderIdSearchClause,
  sellerDeliveryWhere,
  stampedOrderWhere,
  unclosedChargebackLossWhere,
} from "../../utils/order-list-filters";
import { recordRefusalForQueue } from "../../utils/reconciliation-money";
import { stripe, logger, completeOrders, CouponCapReachedError, OutOfStockError, handlePaidOrderCannotComplete, tellBuyerAboutTheRefund, tellBuyerThePaymentIsBeingConfirmed } from "./shared";
import { paidSessionSettled } from "../../utils/paid-session-ack";
import { hasRefundOnRecord } from "../../utils/refund-on-record";
import { stampedOrderStatuses } from "../../utils/reconciliation-statuses";
import { heldUnitsByProduct, releaseReservation } from "../../utils/stock-reservation";
import { couponLimitRefusal, giveBackCouponUse, retakeCouponUse } from "../../utils/coupon-claim";
import { redemptionDedupeKey } from "../../utils/coupon-redemption";
import { logMovementClaim, recordSettledMarkerUnexplained, settledMarkerFor, settledMinorOf, isBenignRaiseMiss, REFUND_SETTLED_ELSEWHERE } from "../../utils/order-refund-record";
import { countedMovementClaim } from "@packages/utils/settled-refund-movement";
import {
  recordReconciliation,
  refundIsUnsettled,
  refundSettlementOf,
} from "../../utils/reconciliation-queue";
import { unset } from "@packages/libs/mongo/unset";
import { receiptConfirmClaimWhere } from "../../utils/order-claim-filters";
import { closeSupersededExpiryWorkItem } from "../../utils/order-expiry-escalation";
import {
  CHARGEBACK_LOSS_NO_REFUND_NOTE,
  chargebackLossAbsentWhere,
  chargebackLossRecorded,
  chargebackLossRecordedWhere,
  handPayoutBlockedByDispute,
} from "@packages/utils/reconciliation-chargeback";
import {
  chargebackBankMinorOf,
  chargebackCloseFiguresOf,
  chargebackClosedOrderNote,
} from "@packages/utils/chargeback-close-copy";
import { pathParam } from "@packages/middleware/params";
import {
  HAND_PAYOUT_REFERENCE_REQUIRED,
  REFUND_AMOUNT_NOT_RECORDED,
  UNVERIFIED_REFUND_PROVIDER_UNREADABLE,
  handPayoutReference,
} from "@packages/utils/hand-payout-reference";
import { CHANNELS, channelOf, isCashOnDelivery as isCashOnDeliveryOrder } from "../../utils/payment-method";
import {
  DELIVERY_DISPUTE_OPEN_STATUSES,
  DELIVERY_DISPUTE_UNSET_COLUMNS,
  canReportDeliveryProblem,
} from "@packages/utils/delivery-dispute";
import { TRUST_DECLARED_DATE_CAP_DAYS } from "@packages/utils/trust-ladder";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import {
  caseHoldsTheMoney,
  noCaseHoldsTheMoney,
  promiseDateAtMidday,
  promiseDateRefusal,
  utcDayStart,
} from "../../utils/case-rules";
import {
  appendRefundSettledIn,
  isDuplicateKey,
  lowerSettledMarkerForFailedRefund,
  orderTotalMinor,
  raiseRefundedMinorToTotal,
  refundRecord,
  recordRefundMovementIn,
  recordRefundObligation,
  settledRefundRecord,
  refundRecordWhere,
  sameNumberAsRead,
} from "../../utils/order-refund-record";
import {
  chargedMinor,
  planRefundAllocation,
  type AllocatableRefund,
  type AllocationPlan,
  type OrderAllocation,
} from "../../utils/refund-allocation";
import type { RefundIssuedAnswer, RefundManualReason } from "../../utils/processRefund";
import {
  REFUND_PROVIDER_UNREAD_NOTE,
  REFUND_PROVIDER_REFUSED_NOTE,
} from "../../utils/processRefund";
import { manualReasonHasNoState } from "@packages/utils/refund-manual-reason";
import {
  buyerRefundCopy,
  handPayoutRecordedCopy,
  type BuyerRefundState,
  MANUAL_REFUND_PROMISE_SELLER,
  disputeRefundClause,
  type DisputeRefundState,
  REFUND_WAITING_TIME,
  refundMethodFor,
} from "../../utils/buyer-refund-copy";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { syncSellerLedgerInTransaction, syncSellerLedgerQuietly } from "../../utils/seller-ledger-write";
// The order writes a closed decision gates, in one place because a repair run has to apply
// exactly what this handler would (utils/chargeback-order-writes.ts).
import {
  DISPUTE_SETTLED_OR_OWED_STATES,
  applyClosedDisputeWrites,
  markDisputeOrdersWritten,
} from "../../utils/chargeback-order-writes";
import { reopenRefundObligationForClearedLoss } from "../../utils/refund-obligation-reopen";
import {
  repriceCaseRefundForReinstatedLoss,
  restoreCaseRefundClosedByChargeback,
  REPRICE_REFUSALS_A_PERSON_SEES,
} from "../../utils/case-refund-reinstated";
import {
  chargebackReinstatedDetail,
  readReinstatedWallets,
  type ReinstatedAudience,
  type ReinstatedWallet,
} from "../../utils/chargeback-reinstated-notice";
import { LEDGER_DIRECTION, earningKeyOf, refundEventIdOf } from "@packages/utils/seller-ledger";
import { deliveryStepEventKind, recordOrderEvent, recordOrderEventIn, recordOrderEventOnly, withOrderEvent, type OrderEventInput } from "../../utils/order-events";
import {
  newestDecidedCaseFirst,
  newestOpenedCaseFirst,
  orderIdsEitherType,
  parseMongoValue,
  readOrderCases,
  readOrderCasesForOrders,
} from "@packages/utils/order-case-rows";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { bumpWalletLock } from "../../utils/wallet-lock";
import { driftStampFor, unclearedDriftWhere } from "@packages/utils/payment-drift";
import { providerRefusedRefund, providerRefusalOf, refundRefusalKindOf } from "@packages/utils/refund-refusal";

// A charge's refunds, each with its own amount and the order it names.
//
// Stripe documents `refunds` on a charge as includable and not returned by
// default, and a webhook payload never expands it, so the list is fetched once
// when it is missing. One attempt, five seconds, no retries: the webhook answers
// Stripe quickly, and a list that cannot be read is a reason to mark the payment
// for a person, not to keep the request open.
const REFUND_LIST_TIMEOUT_MS = 5_000;
// Stripe pages refunds in tens. Five pages is fifty refunds on one charge, far
// past anything this marketplace produces; the cap is there so a bad answer
// cannot spin, and a list that hits it is logged rather than trusted.
const REFUND_LIST_MAX_PAGES = 5;

// Only a refund the provider says succeeded is money returned. Everything else in
// the list is money the buyer does not have: failed and canceled never moved, and
// pending and requires_action are on their way back and can still fail. Counting
// any of them raises the order's refunded figure and lowers the cap a case decides
// against, on money that has not come back - and a pending refund that fails later
// leaves the buyer short of an amount the record already says was returned.
//
// refundIsUnsettled agrees on the unsettled statuses the reconciliation queue and
// charge.refunded guard read: pending, requires_action and unknown are not settled.
// This predicate stays stricter about failed and canceled refunds, which are not
// money returned even though refundIsUnsettled treats those statuses as settled.
const countsAsRefunded = (refund: any): boolean => refund?.status === "succeeded";



const asAllocatableRefund = (refund: any): AllocatableRefund => ({
  id: String(refund?.id ?? ""),
  amountMinor: Math.round(Number(refund?.amount ?? 0)),
  orderId: typeof refund?.metadata?.orderId === "string" ? refund.metadata.orderId : null,
});

const keepRefunds = (list: any[]): AllocatableRefund[] =>
  list.filter(countsAsRefunded).map(asAllocatableRefund);

// The refund states whose FIGURE belongs to another writer, so a provider refund records
// nothing on them: a case's own ("manual_pending"), a hand settlement's ("manual"), a
// chargeback's ("disputed"), and a committed refund whose answer has not been read
// ("unverified"). A case's row is the one this was written for (row 888): the write raised
// refundedMinor under a case that was mid-settlement, and the case's own compare-and-set
// then ran against a number the provider had moved.
//
// "pending" and "refunded" are deliberately absent. "pending" is the state this handler
// parks a cancelled order in for the sweep, so refusing it would leave every
// refunded-in-full order waiting for a sweep that then finds the money already recorded.
// "refunded" is the state money that already came back leaves the row in, and a later
// refund on the same payment still has to be recorded there - a false hold otherwise.
const REFUND_FIGURE_OWNED_BY_ANOTHER_WRITER = ["disputed", "manual", "manual_pending", "unverified"];

// What the promotion refuses: the same rows, plus one already refunded, because promoting
// it says nothing new. The promotion closes a row rather than moving a figure, which is why
// its list is the longer one.
const REFUND_PROMOTION_OWNED_BY_ANOTHER_WRITER = [
  "refunded",
  ...REFUND_FIGURE_OWNED_BY_ANOTHER_WRITER,
];

/** The status clause both writes carry: not a row another writer owns, absent included. */
const notOwnedByAnotherWriter = (states: string[]) => ({
  OR: [
    { refundStatus: { notIn: [...states] } },
    // Prisma on Mongo does not match `notIn` against a field that was never set.
    { refundStatus: { isSet: false } },
  ],
});

/**
 * The refund list's money on one order, for an allocation that adds no figure.
 *
 * `addedMinor` is what the plan raises the committed figure by, and it is zero when the
 * order already carries this money as a reservation - a case decision records the amount
 * it is about to pay before anything leaves - so the plan's own added figure says nothing
 * about money the provider has since sent. The refunds the plan attributed to that order
 * are what landed on it.
 *
 * An allocation that adds nothing took no share of the pool, because a pool share raises
 * the figure; so every refund id here is one that named this order, and their amounts are
 * what it took, up to the figure the plan wrote. A named refund larger than the order
 * spills the rest onto the other orders, and the cap keeps that part out of this one.
 */
const placedByNamedRefundsMinor = (
  allocation: OrderAllocation,
  amountByRefundId: Map<string, number>
): number =>
  Math.min(
    allocation.refundIds.reduce((sum, id) => sum + (amountByRefundId.get(id) ?? 0), 0),
    allocation.targetMinor
  );

// Reads every refund on the charge, not just the first page.
// The refunds on a charge, raw. Two questions are asked of them - what the
// allocation plan may place, and whether the money has actually moved - so the
// list is read once and both ask the same objects, rather than two reads that can
// see different lists.
const readChargeRefundList = async (charge: Stripe.Charge): Promise<any[] | null> => {
  const inline = (charge as any)?.refunds?.data;
  // An inline list is only the whole list when it says something. A payload that
  // arrives with an empty array while the charge reports money refunded is not a
  // list that accounts for nothing, it is a list that was not expanded, so it is
  // read from the provider instead of trusted.
  const inlineIsTheList =
    Array.isArray(inline) && (inline.length > 0 || Number((charge as any)?.amount_refunded ?? 0) === 0);
  try {
    let list: any[];
    let hasMore: boolean;
    if (inlineIsTheList) {
      list = inline;
      hasMore = Boolean((charge as any)?.refunds?.has_more);
    } else {
      const expanded = (await stripe.charges.retrieve(
        charge.id,
        { expand: ["refunds"] },
        { timeout: REFUND_LIST_TIMEOUT_MS, maxNetworkRetries: 0 }
      )) as Stripe.Charge;
      const fetched = (expanded as any)?.refunds?.data;
      if (!Array.isArray(fetched)) {
        logger.error(
          `Stripe returned charge ${charge.id} without a refund list; recording the payment as unattributed rather than guessing.`
        );
        return null;
      }
      list = fetched;
      hasMore = Boolean((expanded as any)?.refunds?.has_more);
    }

    const collected = [...list];
    for (let page = 1; hasMore && page < REFUND_LIST_MAX_PAGES; page += 1) {
      const last = collected[collected.length - 1]?.id;
      if (!last) break;
      const next = (await stripe.refunds.list(
        { charge: charge.id, limit: 100, starting_after: last },
        { timeout: REFUND_LIST_TIMEOUT_MS, maxNetworkRetries: 0 }
      )) as any;
      const pageData = Array.isArray(next?.data) ? next.data : [];
      collected.push(...pageData);
      hasMore = Boolean(next?.has_more);
    }
    if (hasMore) {
      logger.error(
        `Charge ${charge.id} has more refunds than ${REFUND_LIST_MAX_PAGES} pages; the allocation covers the first ${collected.length} and the rest are unplaced.`
      );
    }

    return collected;
  } catch (error) {
    logger.error(
      `Could not read the refund list for charge ${charge.id}: ${(error as Error)?.message}. Recording the payment as unattributed rather than guessing.`
    );
    return null;
  }
};

// create order
// The one admin notice for a paid order a person has to decide about.
//
// Two branches need it - the released-stock one below and the cancelled-while-
// paying one - and a second copy of the recipient lookup, the write and the
// failure log is how one of them ends up silent. A notice that cannot be written
// is logged, never thrown: it is the last thing the webhook does before it
// answers Stripe, and a mail-side failure must not turn a settled payment into a
// retry.
const notifyAdminsAboutPaidOrders = async (details: {
  orderIds: string[];
  total: number;
  sessionId: string;
  paymentIntentId: string;
  title: string;
  message: string;
}) => {
  try {
    const adminUser = await adminRecipient(logger);
    if (adminUser) {
      await prisma.notifications.create({
        data: {
          title: details.title,
          message: details.message,
          creatorId: adminUser.id,
          receiverId: adminUser.id,
          redirect_link: `/dashboard/orders`,
        },
      });
    }
  } catch (notifyError) {
    logger.error(
      `Could not tell an admin about the paid order(s) ${details.orderIds.join(", ")} on payment ${details.paymentIntentId} for session ${details.sessionId}: ${(notifyError as Error)?.message}`,
    );
  }
};

// A payment event that would refund a whole intent finds an order of the session whose
// own record already shows a refund (row 583). A refunding case decision leaves the order in
// pending_payment or abandoned with refundStatus and the amounts written, so the status
// filter that picks the session's orders does not keep it out. Refunding the intent now would
// pay the buyer a second time, so nothing is refunded and nothing is closed: the payment is
// put in front of a person, and the event is answered so Stripe stops retrying a delivery
// that cannot change. Returns true when it refused, so the door can stop before the provider
// call. Each door calls this itself, ahead of its own processRefund.
const refuseRefundOverMoneyOnRecord = async (details: {
  orders: any[];
  eventId: string;
  sessionId: string;
  paymentIntent: any;
  door: string;
}): Promise<boolean> => {
  const onRecord = details.orders.filter((order: any) => hasRefundOnRecord(order));
  if (onRecord.length === 0) return false;
  const ids = onRecord.map((order: any) => order.id);
  const amountMinor =
    Number(details.paymentIntent?.amount_received ?? details.paymentIntent?.amount ?? 0) || null;
  logger.error(
    `Payment ${details.paymentIntent?.id} succeeded for session ${details.sessionId} (${details.door}), but order(s) ${ids.join(", ")} already carry a refund on their record. Nothing was refunded and nothing was closed: a person decides.`
  );
  await notifyAdminsAboutPaidOrders({
    orderIds: ids,
    total: (amountMinor ?? 0) / 100,
    sessionId: details.sessionId,
    paymentIntentId: String(details.paymentIntent?.id ?? ""),
    title: "A payment would refund money already dealt with",
    message: `Payment ${details.paymentIntent?.id} for checkout session ${details.sessionId} landed (${details.door}) and would refund the whole payment, but order(s) ${ids.join(", ")} already record a refund. Nothing was refunded or cancelled. Decide what is still owed to the buyer.`,
  });
  try {
    await recordReconciliation({
      eventId: details.eventId,
      intentId: details.paymentIntent?.id ?? null,
      sessionId: details.sessionId,
      kind: `payment event would refund an order whose refund is already on record (${details.door})`,
      amountMinor,
      orderIds: ids,
    });
  } catch (queueError) {
    logger.error(
      `Could not queue payment ${details.paymentIntent?.id} for reconciliation: ${(queueError as Error)?.message}`
    );
  }
  await redis.set(`stripe-event:${details.eventId}`, 'needs-reconciliation', 'EX', 86400);
  return true;
};

// A payment that landed on an order that was cancelled while it was in flight.
//
// Not the released-stock case below: that one stamps the order as waiting to be
// completed, and this order is not going to be completed - it is cancelled, and
// the buyer's money is with the platform. So the order carries no
// needsReconciliationAt stamp; its own status is the record, and a stamp saying
// "waiting to be completed" would describe a decision nobody has to make.
//
// The debt is recorded where a job can find it, though. A notification is a
// message that scrolls away; the reconciliation queue is re-read at Stripe and
// escalated until the money is back. Without this the only trace of a charge on
// a cancelled order was one notification row.
const tellAdminsAPaidOrderWasCancelled = async (details: {
  orders: Array<any>;
  sessionId: string;
  paymentIntentId: string;
  eventId: string;
  amountMinor: number | null;
}) => {
  const ids = details.orders.map((order: any) => order.id);
  const total = details.orders.reduce(
    (sum: number, order: any) => sum + Number(order.total ?? 0),
    0,
  );
  logger.error(
    `Payment ${details.paymentIntentId} succeeded for session ${details.sessionId}, but order(s) ${ids.join(", ")} were cancelled while it was in flight. Nothing was completed and nothing was refunded: needs a person.`,
  );
  await notifyAdminsAboutPaidOrders({
    orderIds: ids,
    total,
    sessionId: details.sessionId,
    paymentIntentId: details.paymentIntentId,
    title: "Paid order was cancelled before it completed",
    message: `Payment ${details.paymentIntentId} for checkout session ${details.sessionId} landed on order(s) ${ids.join(", ")} (${total.toFixed(2)} EGP) that were cancelled while the payment was in flight. Nothing was completed and nothing was refunded. Decide whether to refund the buyer.`,
  });
  try {
    await recordReconciliation({
      eventId: details.eventId,
      intentId: details.paymentIntentId,
      sessionId: details.sessionId,
      kind: "payment landed on an order that was cancelled while it was in flight",
      amountMinor: details.amountMinor,
      orderIds: ids,
    });
  } catch (queueError) {
    // The notice is already written, so a person still hears about it; the queue
    // is what would chase it without one.
    logger.error(
      `Could not queue payment ${details.paymentIntentId} for reconciliation after its order(s) ${ids.join(", ")} were cancelled: ${(queueError as Error)?.message}`
    );
  }
};

// A paid order whose row is gone by the time the claim is lost.
//
// Row 483: this used to fall into the cancelled branch, so a person was told a
// payment landed on an order that was "cancelled while it was in flight" - a
// sentence about a decision somebody made. Nobody cancelled anything here: the
// row the payment belongs to no longer exists, which is a different problem and
// a different answer, because there is nothing left to complete and nothing to
// refund against.
const tellAdminsAPaidOrderIsMissing = async (details: {
  orders: Array<any>;
  sessionId: string;
  paymentIntentId: string;
  eventId: string;
  amountMinor: number | null;
}) => {
  const ids = details.orders.map((order: any) => order.id);
  const total = details.orders.reduce(
    (sum: number, order: any) => sum + Number(order.total ?? 0),
    0,
  );
  logger.error(
    `Payment ${details.paymentIntentId} succeeded for session ${details.sessionId}, but order(s) ${ids.join(", ")} no longer exist: there is nothing to complete and nothing to refund against. Needs a person.`,
  );
  await notifyAdminsAboutPaidOrders({
    orderIds: ids,
    total,
    sessionId: details.sessionId,
    paymentIntentId: details.paymentIntentId,
    title: "Paid order needs reconciliation: the order no longer exists",
    message: `Payment ${details.paymentIntentId} for checkout session ${details.sessionId} landed on order(s) ${ids.join(", ")} (${total.toFixed(2)} EGP) that no longer exist, so nothing can be completed and nothing can be refunded against them. The money is with the platform: read the payment intent and refund the buyer if the order is really gone.`,
  });
  try {
    await recordReconciliation({
      eventId: details.eventId,
      intentId: details.paymentIntentId,
      sessionId: details.sessionId,
      kind: "payment landed on an order that no longer exists",
      amountMinor: details.amountMinor,
      orderIds: ids,
    });
  } catch (queueError) {
    logger.error(
      `Could not queue payment ${details.paymentIntentId} for reconciliation after its order(s) ${ids.join(", ")} were found missing: ${(queueError as Error)?.message}`
    );
  }
};

// A paid order whose units were given back before the money landed.
//
// The sweep releases an order's stock when it abandons it, so by the time a late
// success arrives those units are back in the pool and may already belong to
// someone else. The payment cannot be refused - Stripe has taken it - and
// completing the order would sell stock it no longer holds; completeOrders'
// fallback would even take another buyer's reservation when available stock runs
// short. So the order is left exactly where it is, marked with the reason, and a
// person decides whether to refund or re-source. No refund is issued here: that
// is a policy decision, and the manual-refund queue exists for it.
// Row 482: why the order is here decides what a person is told. The
// released-stock case is an order the sweep had already abandoned; a lost claim
// is an order whose completion never happened, with its units possibly still
// held. Reusing the first sentence for the second pointed a person at a refund
// when completing the order may be the right answer.
const flagPaidOrdersWithoutStock = async (details: {
  orders: Array<any>;
  sessionId: string;
  paymentIntentId: string;
  userId: string;
  cause: "released-stock" | "lost-claim";
}) => {
  const ids = details.orders.map((order: any) => order.id);
  const total = details.orders.reduce(
    (sum: number, order: any) => sum + Number(order.total ?? 0),
    0,
  );
  const lostClaim = details.cause === "lost-claim";
  const reason = lostClaim
    ? LOST_CLAIM_RECONCILIATION_REASON
    : DEFAULT_RECONCILIATION_REASON;
  // Row 1189. The kind travels with the sentence in the same write, so a reader that asks
  // which of the four facts this stamp is no longer has to match the words - and a sentence
  // edited later cannot silently move a row into another family.
  const kind = lostClaim ? "lost_claim" : "stranded_payment";

  // One moment for the whole run: the stamp and the queue row it supersedes are written with the
  // same time, so a reader comparing them cannot see an order stamped after its own queue row was
  // closed.
  const stampedAt = new Date();

  // Only the orders this run actually stamped are the buyer's to hear about:
  // one that left its status in between belongs to whatever moved it.
  const stampedIds: string[] = [];
  let stampedTotal = 0;

  for (const order of details.orders) {
    const stamped = await prisma.orders.updateMany({
      // Claimed on the status it was read in, so an order that moved on between
      // the read and here is not this branch's to write.
      where: { id: order.id, status: order.status },
      data: {
        paymentIntentId: details.paymentIntentId,
        needsReconciliationAt: stampedAt,
        reconciliationReason: reason,
        reconciliationKind: kind,
        // Only what the order recorded. A rail nobody wrote is left unwritten: a default
        // here turns "we do not know" into "card" on the row an admin reads to decide what
        // money moved, and the row would then disagree with the order it was copied from.
        ...(order.paymentMethod ? { paymentMethod: order.paymentMethod } : {}),
      },
    });
    if (stamped.count > 0) {
      stampedIds.push(order.id);
      stampedTotal += Number(order.total ?? 0);
      // Row 1224: this is the write that answers the expiry queue's question - the payment the
      // sweep could not confirm has now landed - so the row it raised for this order is closed
      // here. Left alone, the row keeps saying the payment was open at expiry for an order that has
      // been paid, and a person works a fact that has ended.
      //
      // This close is not in the stamp's transaction, and cannot be: the stamp is one document
      // written outside any transaction, so there is nothing to join. Unlike the clear's
      // full-refund close, which commits with its order, a failure here leaves the row undecided.
      try {
        if (await closeSupersededExpiryWorkItem(prisma, order.id, stampedAt)) {
          logger.info(
            `Closed the expiry queue row for order ${order.id}: the payment landed after the window, so the question it was raised about has been answered. Nothing was completed, cancelled or refunded by closing it.`,
          );
        }
      } catch (error) {
        // The order is already stamped, and a bookkeeping row is not worth failing the webhook
        // for: the event would be retried and stamp the same order again. The row stays
        // undecided and still says the payment was open, so say so loudly.
        logger.error(
          `Order ${order.id} was stamped as ${kind} but its expiry queue row could not be closed: it is still undecided and still says the payment was open at expiry. ${error}`,
        );
      }
    }
    if (stamped.count === 0) {
      // The order left the status it was read in between the read and here, so
      // it carries no stamp. It is still named in the notification below, so say
      // why, rather than leave a person hunting for a stamp that is not there.
      logger.warning(
        `Could not stamp order ${order.id} as needing reconciliation: it left ${order.status} before the flag was written. It is named in the notification but carries no stamp.`,
      );
    }
  }

  logger.error(
    lostClaim
      ? `Payment ${details.paymentIntentId} succeeded for session ${details.sessionId}, but order(s) ${ids.join(", ")} lost the claim that completes them and were never completed. Nothing was completed and nothing was refunded: needs a person.`
      : `Payment ${details.paymentIntentId} succeeded for session ${details.sessionId}, but order(s) ${ids.join(", ")} were abandoned and their stock released. Nothing was completed and nothing was refunded: needs a person.`,
  );

  await notifyAdminsAboutPaidOrders({
    orderIds: ids,
    total,
    sessionId: details.sessionId,
    paymentIntentId: details.paymentIntentId,
    title: lostClaim
      ? "Paid order needs reconciliation: it was never completed"
      : "Paid order needs reconciliation: its stock was already released",
    message: lostClaim
      ? `Payment ${details.paymentIntentId} for checkout session ${details.sessionId} landed on order(s) ${ids.join(", ")} (${total.toFixed(2)} EGP) whose completion did not go through. The order is still pending or was abandoned, so check whether its units are still held. Nothing was completed and nothing was refunded. Decide whether to complete the order or refund the buyer.`
      : `Payment ${details.paymentIntentId} for checkout session ${details.sessionId} landed after the sweep had released the stock of order(s) ${ids.join(", ")} (${total.toFixed(2)} EGP). Nothing was completed or refunded. Decide whether to refund or re-source.`,
  });

  // The buyer paid for an order this path deliberately leaves alone, and they
  // used to hear nothing at all: the stamp is on a row they cannot see and the
  // admin notice is not theirs. They are told the part that is true - payment
  // received, order being confirmed - and nothing about a date or a refund.
  if (stampedIds.length > 0) {
    try {
      await tellBuyerThePaymentIsBeingConfirmed({
        userId: details.userId,
        orderIds: stampedIds,
        amount: stampedTotal,
      });
    } catch (notifyError) {
      // The stamp and the admin notice are the decision; the buyer's message is
      // a courtesy on top of it. A mail server being down must not turn a
      // settled webhook into a retry that stamps the order twice.
      logger.error(
        `Could not tell user ${details.userId} that their payment for session ${details.sessionId} is being confirmed: ${(notifyError as Error)?.message}`,
      );
    }
  }
};

// How long one attempt may hold a Stripe event before a delivery that finds the
// claim still in place treats it as dead. Shorter than the claim's own TTL, so
// the claim is still there to be judged when the answer matters.
const CLAIM_TTL_SECONDS = 60;
const CLAIM_STALE_AFTER_MS = 45_000;
// What a finished branch leaves behind: a redelivery of the same event is a
// no-op and a 200 is the right answer.
const SETTLED_EVENT_STATES = new Set(["processed", "needs-reconciliation", "refund-queued"]);

const claimValueFor = (startedAt: number) => JSON.stringify({ at: startedAt, token: randomUUID() });

// A read that cannot answer is null, not an exception: this runs while deciding
// whether to answer Stripe 200 or 500, and a Redis hiccup must not turn that
// decision into a throw.
const readOrNull = async <T,>(read: () => Promise<T>): Promise<T | null> => {
  try {
    const value = await read();
    return value ?? null;
  } catch {
    return null;
  }
};

// When the attempt holding this claim started. The value carries it; a claim
// written before it did ("processing") is aged from how much of the TTL is left.
// null when neither the value nor the TTL says, which is not the same as fresh.
export const claimStartedAt = (
  raw: string | null,
  ttlSeconds: number | null,
  nowMs: number
): number | null => {
  if (!raw) return null;
  if (raw !== "processing") {
    try {
      const at = Number(JSON.parse(raw)?.at);
      return Number.isFinite(at) && at > 0 ? at : null;
    } catch {
      return null;
    }
  }
  if (ttlSeconds == null || ttlSeconds < 0) return null;
  return nowMs - Math.max(0, CLAIM_TTL_SECONDS - ttlSeconds) * 1000;
};

// Whether a closed dispute event may be written over what the dispute record already says.
//
// A dispute row is a money input, not a label. The seller ledger skips a dispute that
// reads "won" in its debit loop and pays only a "won" one in its credit loop
// (seller-ledger-write.ts), and the win arm of the handler below clears the order's loss
// record, its stamp and its disputed refund state. So a closed event whose status
// disagrees with the decision already on the row is not an update: it is a second,
// contradicting decision, and applying it takes a loss the bank really did take off the
// order, credits a debit the wallet already wrote, and lets the goods ship - all in one
// write, with nothing comparing the two.
//
// The one event allowed to take a loss off a dispute is charge.dispute.funds_reinstated,
// which is Stripe saying the money came back. A closed(won) is not that, so it may not
// overwrite a row that says "lost"; and a closed(lost) may not overwrite the "won" a
// reinstatement wrote, which would put the loss back on money the bank returned.
//
// A row that is still open, or one that does not exist yet, has no decision to
// contradict: the close is the decision, and it is applied.
const closedStateAgreesWithRecord = (
  recorded: string | null | undefined,
  incoming: string,
): boolean => {
  const current = String(recorded ?? "").trim();
  return current === "" || current === "open" || current === incoming;
};

// The decision a closed dispute event writes, claimed before any order is touched.
//
// closedStateAgreesWithRecord answers what the record already says. It is not a lock: the
// read that asks it is followed by four separate writes - the stamp and the loss on the
// orders, their refund state, this row, and the wallet sync - and two closed events for the
// same dispute with different ids (a lost and a won, which is what a late close and a
// correction look like) both read the row while it still said "open", both pass the guard,
// and both write. Each of the four then takes whichever event wrote last, independently: the
// row can end "won" over an order still carrying the loss the other event stamped and the
// reconciliation queue still showing it, or end "lost" over an order whose loss the win
// cleared and whose refund state it unblocked. Nothing compares them afterwards, so the row
// a person reads and the columns the hand-payout guard, the cancel route and the shipping
// gate read disagree about the same money for good. The wallet does not carry a double debit
// either way - its chargeback rows are keyed per order and dispute, and the cap is claimed,
// not read - but it can end up debited for a loss no order records, with nothing in the
// queue to name it.
//
// So the decision is written before the orders are touched, and the write carries the state
// the read saw: a row that moved in between matches nothing, and the event is refused with
// nothing written, the same way a contradiction found by the read is. A row that did not
// exist yet is created, and the row's own unique key is that claim - the second event's
// create fails and it is refused the same way. A close delivered twice is not affected: the
// row already says what this event is writing, which is one of the states the read accepts.
//
// A payment with several orders is several documents, and Mongo gives no atomic write across
// them, so the claim runs one row at a time and undoes what it had claimed before it answers:
// this file's own rule is that half a close is worse than none. Each undo matches the row
// only while it still carries this event's own state, so it cannot take a decision off a row
// that arrived after it.
//
// What this does not cover, stated rather than implied. charge.dispute.funds_reinstated never
// reads and still writes the row without a claim, on purpose - it is the one event allowed to
// take a loss off a dispute, and when it races a close, a person decides. And the admin
// close-lost route writes this same row to "lost" with no claim at all
// (reconciliation.ts:804), so it can land between the claim below and the order writes that
// claim orders. The claim is what orders this handler's own decisions; it is not an authority
// over every writer of the row. That route writes the order's loss in the same breath, which
// is why the end state stays consistent when it does - the two writers agree about the same
// money, and the failure this row is about was two decisions disagreeing.
const claimDisputeDecision = async (input: {
  orderIds: string[];
  recorded: Array<{
    orderId: string;
    state: string | null | undefined;
    decidedAt?: Date | null;
    providerAmountMinor?: number | null;
    ordersWrittenAt?: Date | null;
  }>;
  disputeId: string;
  paymentIntentId: string;
  state: string;
  decidedAt: Date;
  providerAmountMinor: number | null;
}): Promise<Array<{ orderId: string; state: string | null }>> => {
  const { orderIds, recorded, disputeId, paymentIntentId, state, decidedAt, providerAmountMinor } =
    input;
  // The states the read saw, and the only states this write will accept. The read already
  // refused a row that disagrees with the incoming state, so every state here is "open" or
  // the state being written.
  //
  // A row that carries no state at all cannot be matched by a where - Prisma drops an
  // undefined filter, which would leave the arm as "this order, whatever it says" and claim
  // a row that moved - so such a row is refused here rather than guessed at. The schema
  // makes state required, so this is a document written before the column existed; there is
  // no backfill for it and a person can settle it.
  const stated = recorded.filter((row) => String(row.state ?? "").trim() !== "");
  const unstated = recorded.filter((row) => String(row.state ?? "").trim() === "");
  if (unstated.length > 0) {
    return unstated.map((row) => ({ orderId: row.orderId, state: null }));
  }
  // What each row said when it was read, so a claim that has to be undone is put back to it
  // rather than to a guess.
  const seen = new Map(
    stated.map((row) => [
      row.orderId,
      {
        state: String(row.state),
        decidedAt: row.decidedAt ?? null,
        providerAmountMinor: row.providerAmountMinor ?? null,
        ordersWrittenAt: row.ordersWrittenAt ?? null,
      },
    ]),
  );
  const overtaken: Array<{ orderId: string; state: string | null }> = [];
  const claimed: Array<{
    orderId: string;
    previous: {
      state: string;
      decidedAt: Date | null;
      providerAmountMinor: number | null;
      ordersWrittenAt: Date | null;
    } | null;
  }> = [];

  // Nothing is left half claimed. Each undo matches the row only while it still carries this
  // event's own state, so it cannot take back a decision that landed after this one.
  const undoClaims = async () => {
    for (const claim of claimed) {
      if (claim.previous === null) {
        await prisma.chargeback_disputes.deleteMany({
          where: { disputeId, orderId: claim.orderId, state },
        });
        continue;
      }
      await prisma.chargeback_disputes.updateMany({
        where: { disputeId, orderId: claim.orderId, state },
        data: {
          state: claim.previous.state,
          decidedAt: claim.previous.decidedAt,
          providerAmountMinor: claim.previous.providerAmountMinor,
          // The marker goes back to what the read saw. A row that carried none cannot be
          // put back to none - this client reads an absent field and an explicit null
          // alike, so the undo writes null - and that is the safe direction: the state it
          // restores is the state the read saw, which for a row that had no marker is not
          // a decided state, so no sweep selects it. Erasing an explicit null instead
          // would turn a decision that is still unapplied into a row nobody can tell apart
          // from a finished one.
          ordersWrittenAt: claim.previous.ordersWrittenAt ?? null,
        },
      });
    }
  };

  for (const orderId of orderIds) {
    const previous = seen.get(orderId) ?? null;
    if (previous) {
      const moved = await prisma.chargeback_disputes.updateMany({
        where: { disputeId, orderId, state: previous.state },
        // The marker is set in the same write that commits the decision, and that is the
        // whole point of it: from here until the order writes land, this row says it is a
        // decision nobody has applied, so a crash with no catch behind it leaves a record
        // the sweep can find (utils/chargeback-writes-sweep.ts). A row that does not exist
        // yet is created with the same marker, below.
        data: { state, decidedAt, providerAmountMinor, ordersWrittenAt: null },
      });
      if ((moved?.count ?? 0) === 1) {
        claimed.push({ orderId, previous });
        continue;
      }
      // Which row moved, and to what: the sentence a person reads has to name the decision
      // that beat this one, not only that something did.
      const current = await prisma.chargeback_disputes.findFirst({
        where: { orderId, disputeId },
        select: { state: true },
      });
      overtaken.push({ orderId, state: current?.state ?? null });
      await undoClaims();
      return overtaken;
    }

    try {
      // No `chargeback_opened` event is written here, and that is deliberate: this row is a
      // decision the bank already made, not an opening. The open is recorded once by the
      // webhook's `charge.dispute.created` arm (order-events.ts, keyed on the dispute), and a
      // second event from a close would put two opens in one log.
      await prisma.chargeback_disputes.create({
        data: {
          orderId,
          disputeId,
          paymentIntentId,
          state,
          decidedAt,
          providerAmountMinor,
          // Explicit, not omitted: on Mongo a field left out is absent, and an absent
          // marker is the legacy set the sweep counts and never acts on. A created row
          // that omitted it would be a crash the repair cannot see.
          ordersWrittenAt: null,
        },
      });
      claimed.push({ orderId, previous: null });
    } catch (error: any) {
      // P2002 is Prisma's unique-index hit; 11000 is the raw Mongo duplicate. Either one
      // means another event created this row between the read and here, which is the same
      // lost claim as a row that moved.
      if (error?.code !== "P2002" && error?.code !== 11000) {
        await undoClaims();
        throw error;
      }
      const existing = await prisma.chargeback_disputes.findFirst({
        where: { orderId, disputeId },
        select: { state: true },
      });
      overtaken.push({ orderId, state: existing?.state ?? null });
      await undoClaims();
      return overtaken;
    }
  }
  return overtaken;
};

export const createOrder = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  // Set once this delivery owns the event, so a failure below can hand it back.
  // Stripe retries a 500 within seconds, and a claim that outlives the attempt
  // would turn that retry into a 200: the paid event would never be handled.
  let ownedEventClaim: { key: string; value: string } | null = null;
  // Row 1523: a closed event's decision is committed before the order writes it decides, so
  // a throw in between leaves a decided row over orders that were never touched. The queue
  // reads the orders, and an order this arm never stamped is not in it, so a failure with no
  // retry behind it would leave nothing for a person to see. This names the close that is
  // decided but not yet applied; the catch below puts it on the queue before the error goes
  // back to Stripe, and the write that completes it clears it.
  //
  // The queue entry is the half that needs a catch to run, so it is not the whole record.
  // The other half is the dispute row's own marker: the claim writes `ordersWrittenAt` as an
  // explicit null in the same update that commits the decision, and it is set once the
  // writes have landed. A hard crash in this window - SIGKILL, an OOM, a deploy - runs no
  // catch and writes no queue entry, and the marker is then the only thing that says a
  // decision is unapplied. utils/chargeback-writes-sweep.ts is what reads it.
  let closedDecisionAwaitingWrites: {
    eventId: string;
    intentId: string | null;
    orderIds: string[];
  } | null = null;
  try {
    const stripeSignature = req.headers["stripe-signature"];
    if (!stripeSignature) {
      return res.status(400).send("Missing Stripe signature");
    }

    const rowBody = (req as any).rawBody;

    let event;
    try {
      event = stripe.webhooks.constructEvent(
        rowBody,
        stripeSignature,
        process.env.STRIPE_WEBHOOK_SECRET!
      );
    } catch (error: any) {
      console.error("Webhook signature verification failed.", error.message);
      return res.status(400).send("Webhook Error: invalid signature");
    }

    // Claim the event atomically. Two deliveries of the same event (Stripe's
    // retry racing the first attempt, or two instances behind a load balancer)
    // used to read the key together, both see nothing, and both run the handler.
    // SET NX lets exactly one through. The claim expires after a minute so an
    // attempt that dies mid-way is retried by Stripe instead of being swallowed;
    // every branch below replaces it with "processed" (or "needs-reconciliation")
    // for a day, which is what makes a redelivery a no-op.
    const eventKey = `stripe-event:${event.id}`;
    const claimValue = claimValueFor(Date.now());
    const claimedEvent = await redis.set(eventKey, claimValue, "EX", CLAIM_TTL_SECONDS, "NX");
    if (claimedEvent === null) {
      // Someone else holds this event. A 200 is right for a redelivery of an
      // event that already finished, and for the other delivery of a pair that
      // are racing: the first one is doing the work and a retry would be noise.
      // It is wrong for a claim that has been sitting there. An attempt that
      // died mid-way - a crash, an OOM, a deploy - leaves its claim in place for
      // the rest of the minute, and a 200 tells Stripe the event was handled: no
      // retry ever comes and the paid event is dropped without a trace. So the
      // claim's age decides. Past the bound, answer 500 and let Stripe retry;
      // the retry either finds the claim gone and handles the event, or finds it
      // still there and asks again.
      const heldValue = await readOrNull(() => redis.get(eventKey));
      if (SETTLED_EVENT_STATES.has(heldValue ?? "")) {
        return res.status(200).json({ received: true });
      }
      const heldTtl = await readOrNull(() => redis.ttl(eventKey));
      const startedAt = claimStartedAt(heldValue ?? null, heldTtl ?? null, Date.now());
      const ageMs = startedAt == null ? null : Date.now() - startedAt;
      if (ageMs != null && ageMs <= CLAIM_STALE_AFTER_MS) {
        return res.status(200).json({ received: true });
      }
      logger.error(
        `Stripe event ${event.id} is claimed${ageMs == null ? " with no readable start time" : ` ${Math.round(ageMs / 1000)}s ago`} and has not finished; answering 500 so Stripe retries instead of acknowledging it as a duplicate.`,
      );
      return res.status(500).json({ received: false });
    }
    ownedEventClaim = { key: eventKey, value: claimValue };

    if (event.type === "payment_intent.succeeded") {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      const sessionId = paymentIntent.metadata.sessionId;
      const userId = paymentIntent.metadata.userId;

      // Prisma drops an undefined value from a where clause, so a missing
      // sessionId would turn the queries below into "every pending order" and
      // one stray intent would complete the whole platform: stock taken,
      // coupons burnt, buyers emailed. A missing userId cannot be fixed by
      // retrying either - a 500 would just have Stripe redeliver for days.
      // So neither is allowed to reach a query: the payment is flagged for
      // reconciliation and acknowledged.
      //
      // The intent's own id is the third thing this handler cannot do without (row 4236), and it was
      // the one that could arrive empty: it is what every later read, refund and reconciliation asks
      // for, and the completion stamps it as `paymentIntentId`. A signed event carrying metadata and
      // no id completed the session's orders as Paid with a null payment intent id, so the money was
      // recorded as received with nothing saying which payment received it, and a refund on that
      // order falls to the no-provider arm as if the order had been cash. Measured before this
      // guard: two orders completed Paid with a null intent from one event that named no payment.
      //
      // The old wrong code is described in words on purpose: a text scan over this tree reads a
      // field-and-null literal as a write that drops the pointer, and cannot tell a comment from a
      // statement, so quoting it here would make the comment the defect
      // (cleanup-abandoned-callers.spec.ts).
      const intentId = typeof paymentIntent.id === "string" ? paymentIntent.id.trim() : "";
      if (!sessionId || !userId || !intentId) {
        const missing = [!sessionId && "sessionId", !userId && "userId", !intentId && "id"]
          .filter(Boolean)
          .join(" and ");
        // A payment with no id cannot name itself, so the sentences below name the event instead of
        // printing "Payment undefined" into a log somebody reads during an incident.
        const payment = intentId ? `Payment ${intentId}` : `The payment intent in event ${event.id}`;
        logger.error(
          `${payment} carries no ${missing}${intentId ? " in its metadata" : ""}; no orders were touched. Money taken with no order - needs reconciliation.`
        );
        try {
          const adminUser = await adminRecipient(logger);
          if (adminUser) {
            await prisma.notifications.create({
              data: {
                title: intentId ? "Paid intent with no checkout session" : "Paid intent with no id",
                message: intentId
                  ? `Payment ${intentId} succeeded but its metadata has no ${missing}, so no order could be matched to it. Refund or resolve manually.`
                  : `A payment intent succeeded in event ${event.id} and carries no id of its own${sessionId ? ` (session ${sessionId})` : ""}, so no payment record could be matched to an order. Refund or resolve manually.`,
                creatorId: adminUser.id,
                receiverId: adminUser.id,
                redirect_link: `/dashboard/orders`,
              },
            });
          }
        } catch (notifyError) {
          logger.error(
            `Failed to flag ${payment} with missing ${missing}: ${(notifyError as Error)?.message}`
          );
        }
        // The record is written FIRST, and the marker last, because the record can fail: it
        // reads the queue before it writes, and a read it cannot trust is a refusal. The
        // marker is the one thing that answers Stripe's retry as a duplicate, so a marker
        // written ahead of the record turns a failure here into a payment nobody looks at
        // again - the retry is swallowed and the only trace is a line in a log.
        //
        // The failure is not caught either. Swallowing it answered the event 200 with no
        // record written, which is the same loss by a second route: the notice above is the
        // only thing left, and a notice is not something a job re-reads. Left uncaught it
        // reaches the handler's catch, which gives the claim back and hands the error on, so
        // Stripe sees a 500 and delivers again - and this time there is no marker in the way.
        await recordReconciliation({
          eventId: event.id,
          intentId: intentId || null,
          sessionId: sessionId ?? null,
          kind: intentId ? `paid intent with no ${missing} in its metadata` : "paid intent with no id",
          amountMinor:
            Number((paymentIntent as any).amount_received ?? (paymentIntent as any).amount ?? 0) || null,
        });
        // The 24h key is the dedupe record, not the queue: it says this delivery was
        // answered, and it expires. A payment taken with no session attached is money a
        // person has to settle, so the record above goes somewhere that outlives the key
        // and that a job re-reads at Stripe.
        await redis.set(`stripe-event:${event.id}`, 'needs-reconciliation', 'EX', 86400);
        return res.status(200).json({ received: true });
      }

      // A paid session can hold a pending_payment order and, in the same
      // cart, one the lifecycle cron already abandoned: a multi-shop cart is
      // several orders on one session, and the cron closes them sweep by
      // sweep. Reading only the pending half completed part of what the buyer
      // paid for and left the rest stranded, with no refund and no word to
      // them. Both are read here and claimed together.
      const orders = await prisma.orders.findMany({
        where: { sessionId, status: { in: ["pending_payment", "abandoned"] } },
        include: {
          items: true,
          // A seller blocked or deleted between checkout start and payment
          // must not end up with a paid order nobody can fulfil.
          shop: {
            select: {
              sellerId: true,
              sellers: { select: { isBlocked: true, isDeleted: true } },
            },
          },
        },
      });

      if (orders.length === 0) {
        // Already-completed orders are a duplicate delivery: acknowledge. No
        // orders at all means the state is broken (or the webhook beat the
        // order creation): answering 200 would mark the event processed and
        // Stripe would never retry, leaving money with no order.
        // Every order on the session, read explicitly rather than one arbitrary row.
        // findFirst has no order-by, so a session holding a Paid order beside a
        // Cancelled one could answer with either and this branch would depend on row
        // order. One read answers all three questions the branches below ask: an order
        // holding a different intent, a cancelled order a refund path owns, and a
        // cancelled order nothing owns.
        const sessionOrders = await prisma.orders.findMany({
          where: { sessionId },
          select: {
            id: true,
            paymentIntentId: true,
            status: true,
            refundStatus: true,
            refundedMinor: true,
          // What the buyer paid for delivery on this order, in minor units. The plan's cap is goods
          // plus this, because the charge is both: without it a full refund of a shipped order is
          // short by the delivery figure and the payment reads as unattributed.
          shippingFeeMinor: true,
            refundOwedMinor: true,
            chargebackLostAt: true,
            chargebackLostMinor: true,
          },
        });
        const anyOrder = sessionOrders[0];
        if (anyOrder) {
          // Duplicate deliveries of the SAME intent are normal; a DIFFERENT
          // intent succeeding for a session that already has its orders means
          // a second charge with nothing attached to it. Acknowledge so
          // Stripe stops retrying, but route it to reconciliation instead of
          // marking it processed.
          const handledOrder = sessionOrders.find(
            (order) => order.paymentIntentId && order.paymentIntentId !== paymentIntent.id
          );
          if (handledOrder) {
            const handledIntent = handledOrder.paymentIntentId;
            logger.error(
              `Second paid intent ${paymentIntent.id} for session ${sessionId}; the order holds ${handledIntent}. Money taken with no order - needs reconciliation.`
            );
            try {
              const adminUser = await adminRecipient(logger);
              if (adminUser) {
                await prisma.notifications.create({
                  data: {
                    title: "Duplicate card charge needs reconciliation",
                    message: `A second payment (${paymentIntent.id}) succeeded for checkout session ${sessionId}, but the order was already paid by ${handledIntent}. Refund or resolve manually.`,
                    creatorId: adminUser.id,
                    receiverId: adminUser.id,
                    redirect_link: `/dashboard/orders`,
                  },
                });
              }
            } catch (notifyError) {
              logger.error(`Failed to flag duplicate charge for session ${sessionId}: ${(notifyError as Error)?.message}`);
            }
            // A second charge with no order behind it is the same kind of debt as the
            // branch above: the key records that this delivery was answered, and the queue
            // is what a job can still find tomorrow. Record first, marker last, for the
            // reason the branch above gives - a marker written first answers the retry that
            // is the only way this charge ever reaches the queue - and a record that fails
            // is handed on rather than swallowed, so the 500 brings the delivery back.
            await recordReconciliation({
              eventId: event.id,
              intentId: paymentIntent.id,
              sessionId,
              kind: `second paid intent for a session whose order already holds ${handledIntent}`,
              amountMinor:
                Number((paymentIntent as any).amount_received ?? (paymentIntent as any).amount ?? 0) || null,
            });
            await redis.set(`stripe-event:${event.id}`, 'needs-reconciliation', 'EX', 86400);
            return res.status(200).json({ received: true });
          }
          // A cancelled order that carries a refund on its record is owned by the
          // refund path: the paid-intent sweep cancels with refundStatus "pending" in
          // the same write (order-lifecycle.job.ts:393-396), and the refund job reads
          // that status back (settle-pending-refund.ts:358). Nothing here may reopen
          // the order - a reopened order with a refund pending is worse than either
          // outcome alone - so this delivery is answered without touching it.
          const sweepCancelled = sessionOrders.find(
            (order) =>
              order.status === "Cancelled" &&
              order.paymentIntentId === paymentIntent.id &&
              (Boolean(order.refundStatus) || hasRefundOnRecord(order))
          );
          if (sweepCancelled) {
            logger.warning(
              `Late succeeded webhook for session ${sessionId} (paymentIntent ${paymentIntent.id}): order ${sweepCancelled.id} was already cancelled with refundStatus ${sweepCancelled.refundStatus} by the paid-intent sweep; completing nothing.`
            );
            // Marked apart from an ordinary duplicate, so the key says which
            // delivery found a sweep-cancelled order rather than a redelivery.
            await redis.set(`stripe-event:${event.id}`, 'refund-queued', 'EX', 86400);
            return res.status(200).json({ received: true });
          }
          // A cancelled order that never recorded this payment is money with no
          // order. The checkout was closed before the payment landed, so nothing
          // here will ever complete it, and the branches above only cover the
          // cases where an intent or a refund is already written on the row.
          // Falling through used to log "already handled", mark the event
          // processed and answer 200 - a charge no row, no queue and no person
          // knew about, and no redelivery could revisit.
          //
          // What separates this from a delivery that really was handled is whether
          // the money was ever accounted for, not whether the row carries this
          // intent. A cancelled order carrying its own intent is the ordinary shape
          // here: checkout stamps the intent on every pending order of the session
          // (payment.ts:822-826), an expiry decision can then cancel one of them
          // without ever writing that field back, and the payment lands on a row
          // that is not waiting for it. So the gate names completion and the two
          // ways a cancelled row can still be accounted for:
          //   - a sibling order on the same intent was completed, which is a
          //     multi-shop cart where this one order was cancelled and the money
          //     paid for the rest;
          //   - the row records a lost chargeback, where the bank already returned
          //     the money and the cancellation writes no refund status on purpose
          //     (order-cancel.ts:109-118).
          const tookMoney =
            Number(
              (paymentIntent as any).amount_received ?? (paymentIntent as any).amount ?? 0,
            ) > 0;
          const completedOnThisIntent = sessionOrders.some(
            (order) => order.status === "Paid" && order.paymentIntentId === paymentIntent.id
          );
          const unaccounted = !completedOnThisIntent && tookMoney
            ? sessionOrders.filter(
                (order) =>
                  order.status === "Cancelled" &&
                  !order.refundStatus &&
                  !hasRefundOnRecord(order) &&
                  !chargebackLossRecorded(order)
              )
            : [];
          if (unaccounted.length > 0) {
            const orderIds = unaccounted.map((order) => order.id);
            logger.error(
              `Payment ${paymentIntent.id} succeeded for session ${sessionId}, whose order(s) ${orderIds.join(", ")} are Cancelled and record neither this intent as paid nor a refund. Nothing was completed and nothing was refunded: needs a person.`
            );
            await notifyAdminsAboutPaidOrders({
              orderIds,
              total:
                Number((paymentIntent as any).amount_received ?? (paymentIntent as any).amount ?? 0) / 100,
              sessionId,
              paymentIntentId: paymentIntent.id,
              title: "Paid order was cancelled before it completed",
              message: `Payment ${paymentIntent.id} for checkout session ${sessionId} landed on order(s) ${orderIds.join(", ")}, which are cancelled and record neither this payment nor a refund. Nothing was completed and nothing was refunded. Decide whether to refund the buyer.`,
            });
            try {
              await recordReconciliation({
                eventId: event.id,
                intentId: paymentIntent.id,
                sessionId,
                kind: "payment landed on a cancelled order that recorded no intent and no refund",
                amountMinor:
                  Number(
                    (paymentIntent as any).amount_received ?? (paymentIntent as any).amount ?? 0,
                  ) || null,
                orderIds,
              });
            } catch (queueError) {
              logger.error(
                `Could not queue payment ${paymentIntent.id} for reconciliation: ${(queueError as Error)?.message}`
              );
            }
            // The stamp, so the fact lives on the order and not only in the queue's Redis
            // record. The buyer's support gates read it: a cancelled order whose money is
            // with us is not "nothing to claim for", and without this the row they read is
            // indistinguishable from a cancellation that took nothing. Conditional on the
            // state this arm just read, so a refund recorded in between is not stamped over.
            // The where is a builder so it can be driven against rows: both of its clauses are
            // filters on optional columns, and a wrong shape there matches no row silently.
            const stamped = await prisma.orders.updateMany({
              where: cancelledAfterPaymentStampWhere(orderIds),
              data: {
                needsReconciliationAt: new Date(),
                reconciliationKind: "cancelled_after_payment",
                reconciliationReason: CANCELLED_AFTER_PAYMENT_REASON,
              },
            });
            // The count is read rather than dropped: zero means every row moved between the
            // read above and this write, and the buyer's gate then still says "nothing to
            // claim for" while the queue holds the money. That is a finding, not a no-op.
            if (stamped.count !== orderIds.length) {
              logger.error(
                `Stamped ${stamped.count} of ${orderIds.length} cancelled order(s) for payment ${paymentIntent.id}; the rest moved before the write and need a person to check their buyer-facing state.`
              );
            }
            // Not "processed": this delivery found money with no order, and the
            // key says so, the same way the second-intent branch does.
            await redis.set(`stripe-event:${event.id}`, 'needs-reconciliation', 'EX', 86400);
            return res.status(200).json({ received: true });
          }
          logger.info(`Orders for session ${sessionId} already handled (paymentIntent ${paymentIntent.id}), acknowledging duplicate webhook.`);
          await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
          return res.status(200).json({ received: true });
        }
        logger.error(`No orders found for paid session ${sessionId} (paymentIntent ${paymentIntent.id}); answering 500 so Stripe retries.`);
        // The retry is the first answer, not the only one: a payment with no order row is the
        // one state no sweep here can find, so it is queued too. A record whose orders appear on
        // a later delivery is overwritten by that delivery's own arm; a record whose orders never
        // appear is the only pointer a person will have when Stripe stops retrying.
        try {
          await recordReconciliation({
            eventId: event.id,
            intentId: paymentIntent.id,
            sessionId,
            kind: "paid intent whose checkout session has no order rows",
            amountMinor:
              Number((paymentIntent as any).amount_received ?? (paymentIntent as any).amount ?? 0) || null,
          });
        } catch (queueError) {
          logger.error(
            `Could not queue the order-less payment ${paymentIntent.id} for reconciliation: ${(queueError as Error)?.message}`
          );
        }
        // Hand the claim back: Stripe's retry can arrive inside the minute the
        // claim would otherwise hold, and it has to be handled, not acked.
        await redis.del(eventKey);
        ownedEventClaim = null;
        return res.status(500).json({ received: false });
      }

      // A success on a session the buyer has already replaced is a late 3DS
      // confirmation from a checkout they walked away from: their new session
      // is the live one. Completing this one would leave both carts Paid and
      // the buyer charged twice, so the money goes back and nothing is
      // completed.
      // Not only when an order is already abandoned: a buyer who sat on
      // checkout past the window and then changed the cart leaves the old
      // orders pending_payment with the old intent still payable, and a late
      // success on it must not complete next to the new session.
      if (orders.length > 0) {
        const activeSessionId = await redis.get(`payment-session-user:${userId}`);
        // The key alone is not proof: it can outlive a cancelled checkout. The
        // newer session must hold orders that are still live (pending payment
        // or already paid), otherwise this is the buyer's only payment and it
        // completes below.
        const newerLiveOrder =
          activeSessionId && activeSessionId !== sessionId
            ? await prisma.orders.findFirst({
                where: {
                  sessionId: activeSessionId,
                  status: { notIn: ["abandoned", "Cancelled"] },
                },
                select: { id: true },
              })
            : null;
        if (activeSessionId && activeSessionId !== sessionId && newerLiveOrder) {
          logger.error(
            `Payment ${paymentIntent.id} succeeded for replaced session ${sessionId}; the buyer is now checking out in ${activeSessionId}. Refunding instead of completing both carts.`
          );
          // One card payment covers the whole session, so its orders share a
          // method; if they ever disagree, say so rather than pick silently.
          if (new Set(orders.map((o: any) => o.paymentMethod ?? null)).size > 1) {
            logger.error(
              `Orders of session ${sessionId} disagree on payment method; refunding payment ${paymentIntent.id} by the first order's method.`
            );
          }
          // Before the provider is asked: an order whose refund is already on record
          // is not refunded again (row 583). The claim below runs after the refund, so
          // the read has to be here.
          if (
            await refuseRefundOverMoneyOnRecord({
              orders,
              eventId: event.id,
              sessionId,
              paymentIntent,
              door: "replaced session",
            })
          ) {
            return res.status(200).json({ received: true });
          }
          let refunded = false;
          // The provider accepted the refund without settling it: the money is on
          // its way, and the buyer must not be told we could not confirm it. A throw
          // and the two manual arms (Paymob, no paymentIntentId) leave this false and
          // keep the "could not confirm" sentence; this marks only the pending answer.
          let refundPending = false;
          // The Paymob arm and a row with no paymentIntentId answer with manual: no
          // machine will send that refund, and a person has to move the money.
          let refundManual = false;
          let refundUnverified = false;
          // The provider's own id for the refund this arm issued, when it named one. It goes
          // into each order's settled record so a refund the provider later fails can take
          // its money back off the marker; see the note where it is passed.
          let refundId: string | undefined;
          // The obligation before the send, so the window below is not one a reader of the row
          // can mistake for an unpaid order. See recordRefundObligation.
          const replacedObligation = await recordRefundObligation(prisma, orders);
          try {
            const { processRefund } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
            const result = await processRefund({
              // A real order id, so a refund that reached Stripe before an error is
              // found by the reconcile job (refundAlreadyIssued matches on the
              // orderId metadata) instead of being issued again.
              id: orders[0].id,
              // The order's real method: a non-Stripe payment must never be
              // sent to the Stripe refund API.
              paymentMethod: orders[0]?.paymentMethod ?? null,
              paymentIntentId: paymentIntent.id,
              total: 0,
            });
            refunded = result?.refunded === true;
            refundPending = result?.pending === true;
            refundManual = result?.manual === true;
            refundId = typeof result?.refundId === "string" ? result.refundId : undefined;
          } catch (refundError: any) {
            refundUnverified = !hasProviderRefundRefusal(refundError);
            logger.error(
              `Replaced-session refund failed for session ${sessionId} (payment ${paymentIntent.id}): ${refundError?.message}`
            );
          }
          // The refund returns the whole intent, so every order in the session
          // is cancelled, not only the abandoned ones, and the amount told to
          // the buyer is the whole intent. A pending_payment order left behind
          // would stay pending, hold its stock and be abandoned later with the
          // buyer already refunded in full.
          // What Stripe took is what went back: the intent's own amount, in
          // minor units. The order totals are only the fallback when the event
          // carries none.
          const intentMinor = Number(
            (paymentIntent as any).amount_received ?? (paymentIntent as any).amount,
          );
          const amount =
            Number.isFinite(intentMinor) && intentMinor > 0
              ? intentMinor / 100
              : orders.reduce((sum: number, order: any) => sum + Number(order.total ?? 0), 0);
          // What Stripe took, against what the orders on this session say they cost. Both figures are
          // already here and nothing compared them: the refund uses the provider's number because that
          // is the money that moved, and the order sum was only ever the fallback for an event that
          // carries no amount. A disagreement is not this handler's to settle, and it does not touch
          // `amount` - the provider's figure keeps moving the money - so it is logged and queued for a
          // person instead of being corrected. The belt is for a capture that recorded one total and
          // orders that record another, which is invisible today on every surface.
          const ordersMinor = Math.round(
            orders.reduce((sum: number, order: any) => sum + Number(order.total ?? 0), 0) * 100,
          );
          if (
            orders.length > 0 &&
            Number.isFinite(intentMinor) &&
            intentMinor > 0 &&
            ordersMinor !== intentMinor
          ) {
            logger.error(
              `Payment ${paymentIntent.id} (session ${sessionId}) captured ${intentMinor} minor units, but its ${orders.length} order(s) total ${ordersMinor}: the refund follows the provider and the difference needs a person`
            );
            try {
              await recordReconciliation({
                eventId: event.id,
                intentId: paymentIntent.id,
                sessionId,
                kind: "payment captured an amount the session's orders do not total (replaced session)",
                reason: "captured_amount_mismatch",
                amountMinor: intentMinor,
                orderIds: orders.map((order: any) => order.id),
              });
            } catch (queueError: any) {
              logger.error(
                `Could not queue payment ${paymentIntent.id} for reconciliation: ${queueError?.message}`
              );
            }
          }
          // Each order is claimed on its own current status; only the run that
          // wins releases stock, and only for an order still holding it.
          const releasedItems: Array<{ productId: string; quantity: number }> = [];
          // The provider refunds the settled record counts, and only where the refund is this
          // order's own money. The lower a failed refund runs subtracts the refund's own
          // amount, so on a session refund that covers several orders that amount is not one
          // order's share and the id is left off: the marker then stands on those rows, which
          // the reconciliation sweep is the backstop for. On a one-order session the two
          // figures are the same refund and the id goes on.
          const refundIdsForRecord =
            orders.length === 1 && refundId ? [refundId] : undefined;
          // The orders whose refund record this run actually wrote. Their seller
          // ledger entries are written below, from the order's own record rather
          // than from the refund result, so a refund that settled here cannot sit
          // unaccounted until some unrelated event syncs the order.
          const claimedIds: string[] = [];
          // The orders a note has already been left for on this run. One refund reaches BOTH loops
          // below - the claim first, then the reclaim - so an order the claim refused is asked
          // again by the reclaim and would be noted twice, with two discriminators and two lines for
          // one fact. The header's argument is that a refusal on its own is silence; a pair of
          // identical notes is the other way of getting it wrong.
          const notedIds = new Set<string>();
          for (const order of orders) {
            // The settled record this close writes, built once so the row and the log's append carry the
            // same figure. It is null when the provider has settled nothing, which is the one case where
            // there is no movement for the log to hear about.
            const settledForClose = refunded
              ? settledRefundRecord(order, new Date(), refundIdsForRecord)
              : null;
            const unverified = refundUnverified
              ? refundUnverifiedTransition(order.id, "replaced-session-close-unverified", null)
              : null;
            const claimed = await withOrderEvent(
              prisma,
              {
                orderId: order.id,
                kind: "order_closed",
                actorType: "provider",
                discriminator: `stripe:${event.id}:replaced-session`,
                data: { refunded, from: order.status, cause: "session_replaced" },
              },
              {
                where: {
                  id: order.id,
                  status: order.status,
                  // The refund record below is not this arm's to write over a case's figure, and
                  // the settled marker is pinned to the figure this request read: a charge.refunded
                  // landing between that read and this transaction raises the marker alone, so
                  // every other term still matches and the increment lands on a marker that has
                  // already moved. Pinned, that race makes the write match nothing.
                  AND: [
                    providerCloseNeedsNoRefundRecord(replacedObligation.identity, order),
                    sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null),
                  ],
                },
                data: {
                  status: "Cancelled",
                  // The provider answered for this order's money, so the marker goes
                  // with the status it settles: without it the row says the refund
                  // settled and cannot say how much moved, and a hand payout on it is
                  // refused as unprovable rather than priced.
                  ...(settledForClose ?? unverified?.data ?? refundRecord(refunded, order.total)),
                  paymentIntentId: paymentIntent.id,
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
            if (claimed.count !== 1) {
              // Either the order moved, or its refund belongs to a case or a person. The
              // second is the one that used to overwrite: the row keeps its own figure and
              // the provider's refund is recorded on the log with the amount and the id.
              //
              // The row asked about is the one the claim met, not the one this run read: a record
              // written between that read and this transaction leaves the copy in hand clean, and
              // the note below would be skipped on exactly the window the claim exists for. A
              // re-read that also carries nothing says nothing - the claim can lose on the status
              // or on the settled marker alone, and a line on every one of those turns a silent
              // window into a noisy one. Nothing is retried here: the money does not move on this
              // run either way, and the note is what tells a person it did not.
              const carrying = claimed.count === 0 ? await rowTheClaimMet(order) : null;
              // Two of these three clauses are load-bearing and one is symmetry. `notedIds.add` is
              // what keeps one refund to one line: without it the same order is noted twice and the
              // log carries two, which a case reds on. The `!notedIds.has(carrying.id)` here cannot
              // fire - `notedIds` is keyed by the row's id and this loop walks distinct orders, so
              // nothing has been added for this order before this line runs - and it stays so the
              // two sites read alike. The reclaim's check below is the one that does the work,
              // because only the reclaim can meet an order this loop has already noted.
              if (carrying && rowCarriesSomeoneElsesRecord(carrying, replacedObligation.identity) && !notedIds.has(carrying.id)) {
                notedIds.add(carrying.id);
                await noteProviderRefundOwnedElsewhere({
                  order: carrying,
                  refunded,
                  refundId: refundIdsForRecord?.[0] ?? refundId ?? null,
                  eventId: event.id,
                  arm: "replaced-session",
                });
              }
              continue;
            }
            claimedIds.push(order.id);
            // An abandoned order gave its stock back when the cron closed it
            // (the cron releases on that transition), so only a pending_payment
            // order is still holding units here - and only a row this run claimed
            // releases anything at all. A refused row is not this run's to close, so
            // its units stay with whatever closes it; see closeReleasesStock.
            if (closeReleasesStock(order)) {
              releasedItems.push(
                ...(order.items ?? []).map((item: any) => ({
                  productId: item.productId,
                  quantity: item.quantity,
                })),
              );
            }
          }
          // An order the cron moved to abandoned between the read and the claim
          // lost that claim; it is still unrefunded in the books, so close it
          // here. A pending order the cron has not touched cannot lose here.
          // One order at a time, because what the order records about its own
          // refund is per order: refundedMinor is that order's amount.
          for (const order of orders) {
            // The claim above already closed this order, so the reclaim has nothing to do with it:
            // its where can only match an `abandoned` row, and this run has just written `Cancelled`
            // on the row it closed. Asking anyway is how this loop came to lose by construction and
            // then read its own close back through `rowTheClaimMet` as a record someone else owns -
            // which put the delivery's refund on the log twice.
            if (claimedIds.includes(order.id)) continue;
            // The settled record this close writes, built once so the row and the log's append carry the
            // same figure. It is null when the provider has settled nothing, which is the one case where
            // there is no movement for the log to hear about.
            const settledForClose = refunded
              ? settledRefundRecord(order, new Date(), refundIdsForRecord)
              : null;
            const unverified = refundUnverified
              ? refundUnverifiedTransition(order.id, "replaced-session-reclaim-unverified", null)
              : null;
            const reclaimed = await withOrderEvent(
              prisma,
              {
                orderId: order.id,
                kind: "order_closed",
                actorType: "provider",
                discriminator: `stripe:${event.id}:replaced-session-reclaim`,
                data: { refunded, from: "abandoned", cause: "session_replaced" },
              },
              {
              // A stamped order is one a person is reconciling: the refund of
              // this replaced session has already gone back at Stripe, so the
              // order is theirs to settle and not this handler's to close. A
              // guard rather than a demonstrated sequence - no path puts a
              // stamped order in this set today - but the stamp is the lock the
              // lifecycle sweeps honour, and a write that can move an order
              // without naming it is the hole this row is about.
              where: {
                id: order.id,
                status: "abandoned",
                // The stamp is the reconciliation lock; the second arm is the refund a case or
                // a person owns, which this close records on the log rather than over; and the
                // marker is pinned for the reason the claim above states - this write increments
                // it, so it has to be the marker this request read.
                AND: [
                  unset("needsReconciliationAt"),
                  providerCloseNeedsNoRefundRecord(replacedObligation.identity, order),
                  sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null),
                ],
              },
              data: {
                status: "Cancelled",
                // Same pair as the claim above, for the order the cron abandoned
                // between the read and that claim.
                ...(settledForClose ?? unverified?.data ?? refundRecord(refunded, order.total)),
                paymentIntentId: paymentIntent.id,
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
            if (reclaimed.count === 1) claimedIds.push(order.id);
            else if (reclaimed.count === 0) {
              // The same window as the claim above, and the same answer: ask the row the refusal
              // met. The reclaim runs after the cron may have moved the order, so it loses more
              // often than the claim does, and every one of those losses is silent without this.
              const carrying = await rowTheClaimMet(order);
              // Unless the claim above already said it for this order: one refund, one line.
              if (carrying && rowCarriesSomeoneElsesRecord(carrying, replacedObligation.identity) && !notedIds.has(carrying.id)) {
                notedIds.add(carrying.id);
                await noteProviderRefundOwnedElsewhere({
                  order: carrying,
                  refunded,
                  refundId: refundIdsForRecord?.[0] ?? refundId ?? null,
                  eventId: event.id,
                  arm: "replaced-session-reclaim",
                });
              }
            }
          }
          for (const orderId of claimedIds) {
            await syncSellerLedgerQuietly(orderId, logger);
          }
          if (releasedItems.length > 0) {
            await releaseReservation({
              sessionId,
              items: releasedItems,
              reason: `replaced session ${sessionId}`,
            });
          }
          try {
            await tellBuyerAboutTheRefund({
              userId,
              productId: "",
              orderIds: orders.map((order: any) => order.id),
              amount,
              refunded,
              refundPending,
              refundManual,
            });
          } catch (notifyError) {
            logger.error(
              `Could not tell user ${userId} about the replaced-session refund for ${sessionId}: ${(notifyError as Error)?.message}`
            );
          }
          await redis.set(`stripe-event:${event.id}`, 'needs-reconciliation', 'EX', 86400);
          return res.status(200).json({ received: true });
        }
      }

      // The seller took the order, then an admin blocked or deleted them. The
      // buyer's money is already taken, so the order cannot simply complete:
      // refund it and say sorry, which is the call Zeyad made.
      const unavailableShopOrders = orders.filter(
        (order: any) => order.shop?.sellers?.isBlocked || order.shop?.sellers?.isDeleted,
      );
      if (unavailableShopOrders.length > 0) {
        // Before the provider is asked (row 583): the refund below is of the whole
        // payment, so one order with a refund already on record stops it.
        if (
          await refuseRefundOverMoneyOnRecord({
            orders,
            eventId: event.id,
            sessionId,
            paymentIntent,
            door: "seller unavailable",
          })
        ) {
          return res.status(200).json({ received: true });
        }
        let refunded = false;
        // Same two states as the replaced-session arm: pending is not a failure, and
        // this marks only the pending answer. A throw, and the two manual arms that
        // return refunded:false without throwing (Paymob, no paymentIntentId), all
        // leave it false and keep the email's "could not confirm" sentence.
        let refundPending = false;
        // Same as the replaced-session arm: manual means a person moves the money,
        // and the email must not promise a retry.
        let refundManual = false;
        let refundUnverified = false;
        // The provider's own id for the refund this arm issued, when it named one. Same use
        // as the replaced-session arm above.
        let refundId: string | undefined;
        // The same obligation-first write as the replaced-session arm, for the same window.
        const sellerUnavailableObligation = await recordRefundObligation(prisma, orders);
        try {
          const { processRefund } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
          const result = await processRefund(
            {
              // A real order id, so a refund that reached Stripe before an error is found by the
              // reconcile job (refundAlreadyIssued matches on the orderId metadata) instead of
              // being issued again. The session id this used to carry named no order row, so no
              // order-id match could attribute the refund - the same reason the replaced-session
              // arm above passes its order.
              id: orders[0].id,
              paymentMethod: orders[0]?.paymentMethod ?? null,
              paymentIntentId: paymentIntent.id,
              total: 0,
            },
            {
              // The key this arm has always sent, named by the door and the session rather than by
              // the order: this refund is the whole payment, which a legacy session can spread over
              // several orders. Naming it explicitly keeps the promise's key unchanged now that the
              // id above is a real order - a retry of an in-flight refund must carry the same key.
              idempotencyKey: refundPromiseKey(
                `seller-unavailable-${sessionId}`,
                paymentIntent.id,
                "whole-intent",
                0,
              ),
            },
          );
          refunded = result?.refunded === true;
          refundPending = result?.pending === true;
          refundManual = result?.manual === true;
          refundId = typeof result?.refundId === "string" ? result.refundId : undefined;
        } catch (refundError: any) {
          refundUnverified = !hasProviderRefundRefusal(refundError);
          logger.error(
            `Seller-unavailable refund failed for session ${sessionId} (payment ${paymentIntent.id}): ${refundError?.message}`
          );
        }

        const amount = orders.reduce(
          (sum: number, order: any) => sum + Number(order.total ?? 0),
          0,
        );
        // Each order is claimed on its own current status, and only the run
        // that wins the conditional update releases its stock. Reading the
        // statuses first and updating afterwards is a race: the lifecycle cron
        // can claim and release an order in between, and a release here would
        // then land a second time on whatever reservation exists by then.
        const releasedItems: Array<{ productId: string; quantity: number }> = [];
        // Same as the replaced-session arm: what this run recorded is synced here,
        // so the seller's reversal is written by the refund that settled it.
        // Same rule as above: the id goes on a record only where the session has one order,
        // because the lower subtracts the refund's own amount and a session refund's amount
        // is not one order's share.
        const refundIdsForRecord =
          orders.length === 1 && refundId ? [refundId] : undefined;
        const claimedIds: string[] = [];
        for (const order of orders) {
          // The settled record this close writes, built once so the row and the log's append carry the
          // same figure. It is null when the provider has settled nothing, which is the one case where
          // there is no movement for the log to hear about.
          const settledForClose = refunded
            ? settledRefundRecord(order, new Date(), refundIdsForRecord)
            : null;
          const unverified = refundUnverified
            ? refundUnverifiedTransition(order.id, "seller-unavailable-close-unverified", null)
            : null;
          const claimedOrder = await withOrderEvent(
            prisma,
            {
              orderId: order.id,
              kind: "order_closed",
              actorType: "provider",
              discriminator: `stripe:${event.id}:seller-unavailable`,
              data: { refunded, from: order.status, cause: "shop_blocked" },
            },
            {
              where: {
                id: order.id,
                status: order.status,
                // The record this close would write is not its to write over a case's figure: a
                // row that already carries one is refused here, the way the replaced-session claim
                // refuses it. The marker is pinned for the reason that claim states - the settled
                // write below increments it, so it has to be the one this request read.
                AND: [
                  providerCloseNeedsNoRefundRecord(sellerUnavailableObligation.identity, order),
                  sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null),
                ],
              },
              data: {
                status: "Cancelled",
                // The seller cannot fulfil and the provider has taken the money back:
                // the marker rides the status, for the reason the replaced-session
                // claim states above.
                ...(settledForClose ?? unverified?.data ?? refundRecord(refunded, order.total)),
                paymentIntentId: paymentIntent.id,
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
          if (claimedOrder.count !== 1) {
            // The order moved, or its refund record is one this run did not write and the claim
            // above refused it. Nothing is written over that figure, and the provider's refund is
            // recorded on the log instead.
            //
            // The earlier gate, `refuseRefundOverMoneyOnRecord`, returns a row a case or a person
            // owns before the provider is asked - but it reads `hasRefundOnRecord`, which does not
            // see `refundSettledMinor`. A row carrying the settled marker and no status therefore
            // passes that gate, is refused here, and would be refused in silence: the note is the
            // only thing that says the money went back and the row was left alone.
            const carrying = claimedOrder.count === 0 ? await rowTheClaimMet(order) : null;
            if (carrying && rowCarriesSomeoneElsesRecord(carrying, sellerUnavailableObligation.identity)) {
              await noteProviderRefundOwnedElsewhere({
                order: carrying,
                refunded,
                refundId: refundIdsForRecord?.[0] ?? refundId ?? null,
                eventId: event.id,
                arm: "seller-unavailable",
              });
            }
            continue;
          }
          claimedIds.push(order.id);
          // An abandoned order gave its stock back when the cron closed it;
          // only a pending_payment one is still holding units, and only a row this
          // run claimed releases them; see closeReleasesStock.
          if (closeReleasesStock(order)) {
            releasedItems.push(
              ...(order.items ?? []).map((item: any) => ({
                productId: item.productId,
                quantity: item.quantity,
              })),
            );
          }
        }

        for (const orderId of claimedIds) {
          await syncSellerLedgerQuietly(orderId, logger);
        }
        if (releasedItems.length > 0) {
          await releaseReservation({
            sessionId,
            items: releasedItems,
            reason: `seller unavailable, session ${sessionId}`,
          });
        }

        try {
          await tellBuyerAboutTheRefund({
            userId,
            productId: "",
            orderIds: orders.map((order: any) => order.id),
            amount,
            refunded,
            refundPending,
            refundManual,
            template: "order-cancelled-seller-unavailable",
            // No subject here: tellBuyerAboutTheRefund names the arm, and one copy of
            // that mapping is the point - a second one drifts.
            reason: "seller-unavailable",
          });
        } catch (notifyError) {
          logger.error(
            `Could not tell user ${userId} that session ${sessionId} was cancelled with an unavailable seller: ${(notifyError as Error)?.message}`
          );
        }

        try {
          const adminUser = await adminRecipient(logger);
          if (adminUser) {
            await prisma.notifications.create({
              data: {
                title: "Paid order cancelled: seller unavailable",
                message: `Checkout session ${sessionId} was paid (${paymentIntent.id}) but its seller is blocked or deleted. ${orders.length} order(s) worth ${amount.toFixed(2)} EGP were cancelled and ${refunded ? "refunded" : "queued for refund"}.`,
                creatorId: adminUser.id,
                receiverId: adminUser.id,
                redirect_link: `/dashboard/orders`,
              },
            });
          }
        } catch (notifyError) {
          logger.error(
            `Could not notify an admin about the unavailable-seller cancellation for ${sessionId}: ${(notifyError as Error)?.message}`
          );
        }

        await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
        return res.status(200).json({ received: true });
      }

      const user = await prisma.users.findUnique({ where: { id: userId } });
      if (!user) {
        // Same reasoning: retry instead of dropping a paid order.
        logger.error(`User ${userId} not found while processing paid order for session ${sessionId}; answering 500 so Stripe retries.`);
        await redis.del(eventKey);
        ownedEventClaim = null;
        return res.status(500).json({ received: false });
      }

      // Split before completing, and decide by the units actually held rather
      // than by the status. Released stock does not imply an abandoned order:
      // a session that could not be stored leaves its orders pending_payment and
      // releases their hold (payment.ts:955-990), and abandonOrder releases
      // before it flips the status (order-lifecycle.job.ts:136-159). Either way
      // a pending order can be holding nothing, and completing it spends another
      // buyer's reservation - completeOrders converts reservedStock when
      // available stock runs short.
      //
      // Which order of a session wins when two need the same product follows the
      // read order of `orders`, which has no orderBy - unreachable in app data,
      // since orders is unique on [sessionId, shopId] and a product has one shop.
      //
      // Quantity matters as much as presence: a row for 1 unit does not pay for
      // an order of 3. commitReservation reports the product committed whenever
      // it converts its row, whatever the row's quantity, so the rest of the
      // line is skipped and the order goes Paid for units never taken.
      const heldNow = await heldUnitsByProduct(sessionId);
      const reservationRows = await prisma.stock_reservations.count({
        where: { sessionId },
      });
      const remainingHeld = new Map(heldNow);
      const completableOrders: Array<any> = [];
      const strandedOrders: Array<any> = [];
      for (const order of orders) {
        const lines: Array<{ productId: string; quantity: number }> = order.items ?? [];
        // A session with no reservation rows at all predates the table: there is
        // nothing to compare against, and it completes the way it always did.
        if (reservationRows === 0) {
          completableOrders.push(order);
          continue;
        }
        // One product can appear on more than one line (two sizes of the same
        // shirt are two lines with one product id), so the order's lines are
        // totalled per product first. Comparing line by line would check each
        // line against the same balance and pass an order that is short overall.
        const neededByProduct = new Map<string, number>();
        for (const item of lines) {
          neededByProduct.set(
            item.productId,
            (neededByProduct.get(item.productId) ?? 0) + item.quantity,
          );
        }
        const short = Array.from(neededByProduct).some(
          ([productId, needed]) => (remainingHeld.get(productId) ?? 0) < needed,
        );
        if (short) {
          strandedOrders.push(order);
          continue;
        }
        for (const [productId, needed] of neededByProduct) {
          remainingHeld.set(
            productId,
            (remainingHeld.get(productId) ?? 0) - needed,
          );
        }
        completableOrders.push(order);
      }

      // What the provider captured, against what the whole session's orders say they cost. Both
      // figures are already in hand: the intent is the event's own object and `orders` is the list
      // this arm split a moment ago.
      //
      // The sum is over `orders`, never over `completableOrders`. This arm does not write every order
      // it read - a short-stock order is stranded and refunded below, an order whose claim was lost
      // is another, and an order the read missed is not in the list at all - so a capture that
      // exceeds the completed total is the ordinary outcome of a session that did not complete whole,
      // not a disagreement. The replaced-session arm compares this same array for a different reason
      // (there every order is being closed), so the reasoning does not carry over: the array is right
      // here because it is the whole session, not because it is what gets written.
      //
      // Nothing is corrected. The capture is the money that moved and these orders keep it; a
      // disagreement is logged with both figures and queued through the instrument the rest of this
      // file uses, so the escalation reaches a person instead of a log nobody reads.
      const capturedMinor = Number(
        (paymentIntent as any).amount_received ?? (paymentIntent as any).amount,
      );
      const sessionOrdersMinor = Math.round(
        orders.reduce((sum: number, order: any) => sum + Number(order.total ?? 0), 0) * 100,
      );
      if (
        orders.length > 0 &&
        Number.isFinite(capturedMinor) &&
        capturedMinor > 0 &&
        sessionOrdersMinor !== capturedMinor
      ) {
        logger.error(
          `Payment ${paymentIntent.id} (session ${sessionId}) captured ${capturedMinor} minor units, but its ${orders.length} order(s) total ${sessionOrdersMinor}: the money is the provider's and the difference needs a person`
        );
        try {
          await recordReconciliation({
            eventId: event.id,
            intentId: paymentIntent.id,
            sessionId,
            kind: "payment captured an amount the session's orders do not total (ordinary capture)",
            reason: "captured_amount_mismatch",
            amountMinor: capturedMinor,
            orderIds: orders.map((order: any) => order.id),
          });
        } catch (queueError: any) {
          logger.error(
            `Could not queue payment ${paymentIntent.id} for reconciliation: ${queueError?.message}`
          );
        }
      }

      let completedOrders: Array<any> = [];
      try {
        if (completableOrders.length > 0) {
          completedOrders = await completeOrders(
            completableOrders,
            user,
            {
              status: "Paid",
              paymentIntentId: intentId,
              // The order never recorded how it was paid: checkout leaves the
              // field empty and this was the first place that knew. Without it
              // a paid card order shows a blank method in every list, and the
              // refund path only reached Stripe by falling through its default
              // branch. Same label the cash path writes ("Cash on Delivery"),
              // and the one the confirmation email uses.
              paymentMethod: CHANNELS.CARD,
            },
            stampedOrderStatuses(),
          );
        }
      } catch (error) {
        if (error instanceof OutOfStockError) {
          // The payment is already taken and nothing was changed on our side.
          // Retrying the completion would fail the same way, so answer 200 and
          // flag it. A session a case holds is the exception: the money has not
          // been dealt with, so that one does not ack.
          const outcome = await handlePaidOrderCannotComplete({
            productId: error.productId,
            sessionId,
            paymentReference: paymentIntent.id,
            userId,
            // completeOrders rolled back, so every order of the session is
            // still in the status it was read in - pending or abandoned.
            statuses: stampedOrderStatuses(),
          });
          if (!paidSessionSettled(outcome)) {
            await redis.del(eventKey);
            ownedEventClaim = null;
            return res.status(500).json({ received: false });
          }
          await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
          return res.status(200).json({ received: true });
        }
        if (error instanceof CouponCapReachedError) {
          // The money is taken and the discount cannot be honoured. Charging the
          // full price instead would be a total the buyer never agreed to, so the
          // session is refunded and closed, and the buyer is told why.
          const outcome = await handlePaidOrderCannotComplete({
            reason: "coupon-unavailable",
            couponCode: error.couponCode,
            sessionId,
            paymentReference: paymentIntent.id,
            userId,
            statuses: stampedOrderStatuses(),
          });
          if (!paidSessionSettled(outcome)) {
            await redis.del(eventKey);
            ownedEventClaim = null;
            return res.status(500).json({ received: false });
          }
          await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
          return res.status(200).json({ received: true });
        }
        throw error;
      }

      // completeOrders answers with the orders it actually claimed. An order it
      // skipped - the claim matched 0 rows inside the transaction - is not in
      // that list, and until this existed it was acknowledged with nothing
      // written anywhere: the session keys were deleted, the event was marked
      // processed and Stripe was told 200, so no redelivery ever revisited it.
      // The buyer had paid for an order that stayed pending_payment, or was
      // cancelled, with no stamp, no name and no queue.
      //
      // A lost claim is not always a lost order, so the state decides. One read
      // answers it for every order that lost its claim, and the same read is
      // what the two branches below name:
      //
      //   pending_payment / abandoned  the race this is here for - the money
      //                                landed and the order never completed.
      //                                Stamped and named, through the same
      //                                released-stock path as a short order.
      //   Paid                         a replay, or another path completed it
      //                                first. Nothing to reconcile: not flagged,
      //                                or every redelivery would raise an alert.
      //   no row at all                the order the payment belongs to is
      //                                gone. Its own notice (row 483): nothing
      //                                was cancelled, and there is nothing left
      //                                to complete or refund against.
      //   anything else (Cancelled)    the money landed on an order that will
      //                                not be fulfilled. Its own notice, and no
      //                                stamp: the order's status is the record
      //                                and a person decides about the money.
      const completedIds = new Set(completedOrders.map((order: any) => order.id));
      const lostClaims = completableOrders.filter(
        (order: any) => !completedIds.has(order.id),
      );
      const unclaimed: Array<any> = [];
      const cancelledWhilePaying: Array<any> = [];
      const missing: Array<any> = [];
      if (lostClaims.length > 0) {
        const currentRows = await prisma.orders.findMany({
          where: { id: { in: lostClaims.map((order: any) => order.id) } },
          select: { id: true, status: true },
        });
        const statusById = new Map(
          currentRows.map((row: any) => [row.id, row.status]),
        );
        for (const order of lostClaims) {
          const status = statusById.get(order.id);
          if (status === "pending_payment" || status === "abandoned") {
            // Claimed on the status just read, so an order that moves again
            // before the stamp still loses the stamp and keeps the notice.
            unclaimed.push({ ...order, status });
            continue;
          }
          if (status === "Paid") {
            logger.info(
              `Order ${order.id} was already completed when this delivery reached it, so its claim was lost to a replay rather than to a dropped order; nothing to flag.`,
            );
            continue;
          }
          // Row 483: no row at all is not the cancelled case. Nothing was
          // cancelled; the order is gone, and telling a person it was cancelled
          // sends them looking for a decision nobody made.
          if (status === undefined) {
            missing.push(order);
            continue;
          }
          cancelledWhilePaying.push(order);
        }
      }

      // Flagged only once completion has succeeded or had nothing to do. Before
      // that, the out-of-stock branch reads every session order in
      // ["pending_payment", "abandoned"] and cancels and refunds them: a stamp
      // written first would survive that, leaving an order stamped
      // needs-reconciliation and cancelled-and-refunded at once, with a
      // notification that says nothing was refunded.
      // Row 482: the two causes get their own notice, because they are different
      // facts and one sentence for both told a lost-claim order its stock had
      // been released.
      if (strandedOrders.length > 0) {
        await flagPaidOrdersWithoutStock({
          orders: strandedOrders,
          sessionId,
          paymentIntentId: paymentIntent.id,
          userId,
          cause: "released-stock",
        });
      }
      if (unclaimed.length > 0) {
        await flagPaidOrdersWithoutStock({
          orders: unclaimed,
          sessionId,
          paymentIntentId: paymentIntent.id,
          userId,
          cause: "lost-claim",
        });
      }

      if (missing.length > 0) {
        await tellAdminsAPaidOrderIsMissing({
          orders: missing,
          sessionId,
          paymentIntentId: paymentIntent.id,
          eventId: event.id,
          amountMinor:
            Number((paymentIntent as any).amount_received ?? (paymentIntent as any).amount ?? 0) || null,
        });
      }

      if (cancelledWhilePaying.length > 0) {
        await tellAdminsAPaidOrderWasCancelled({
          orders: cancelledWhilePaying,
          sessionId,
          paymentIntentId: paymentIntent.id,
          eventId: event.id,
          amountMinor:
            Number((paymentIntent as any).amount_received ?? (paymentIntent as any).amount ?? 0) || null,
        });
      }

      await redis.del(`payment-session:${sessionId}`);
      if (userId) {
        await redis.del(`payment-session-user:${userId}`);
      }
      await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
      return res.status(200).json({ received: true });
    }

    // A chargeback used to be acknowledged and forgotten: no order was
    // marked, no seller was told, and the shipping guard only looks at
    // refundStatus, so the goods went out while the money was pulled back.
    // Stripe's own event is the only warning we get.
    //
    // Row 1455: `charge.dispute.funds_reinstated` is the third event on this arm. It is
    // Stripe saying the money went back to the platform's balance - a dispute won, or a
    // loss the bank reversed later. Without it a seller stays debited for money the bank
    // handed back until a closed(won) arrives, and a closed event that was missed leaves
    // nothing to recover it: no other signal says the loss is over.
    if (
      event.type === "charge.dispute.created" ||
      event.type === "charge.dispute.closed" ||
      event.type === "charge.dispute.funds_reinstated"
    ) {
      const dispute = event.data.object as Stripe.Dispute;
      const intentId =
        typeof dispute.payment_intent === "string"
          ? dispute.payment_intent
          : dispute.payment_intent?.id;

      if (!intentId) {
        logger.error(
          `Stripe ${event.type} ${dispute.id} carries no payment_intent; no order could be matched. Needs reconciliation.`
        );
        await redis.set(`stripe-event:${event.id}`, 'needs-reconciliation', 'EX', 86400);
        return res.status(200).json({ received: true });
      }

      const disputedOrders = await prisma.orders.findMany({
        where: { paymentIntentId: intentId, isDeleted: false },
        select: {
          id: true,
          total: true,
          status: true,
          refundStatus: true,
          userId: true,
          shop: { select: { sellerId: true } },
        },
      });

      if (disputedOrders.length === 0) {
        logger.error(
          `Stripe ${event.type} ${dispute.id} is for payment ${intentId}, which matches no order. Money is being pulled back with nothing to act on - needs reconciliation.`
        );
        await redis.set(`stripe-event:${event.id}`, 'needs-reconciliation', 'EX', 86400);
        return res.status(200).json({ received: true });
      }

      // Closed with no money lost counts as won and unblocks shipping: won,
      // warning_closed (an inquiry that closed without a chargeback) and
      // prevented (it never became a chargeback). Only "lost" is a loss. Any
      // other closed status is not a clear outcome and stays blocked, which is
      // the safe default.
      const closed = event.type === "charge.dispute.closed";
      // Row 1455: the bank returned the money. Read as a win, because the two things a
      // win does are the two things this event needs: the loss record and its stamp come
      // off the order, and the wallet sync credits back the debit the loss wrote. The
      // dispute's own status is not consulted - it can still read "lost" on a payment
      // whose loss was reversed, and Stripe's reinstatement is the later fact about the
      // money either way.
      const reinstated = event.type === "charge.dispute.funds_reinstated";
      // A plain string: the installed Stripe typings do not list "prevented".
      const status: string = dispute.status;
      const won =
        reinstated ||
        (closed && (status === "won" || status === "warning_closed" || status === "prevented"));
      const lost = closed && status === "lost";
      const disputeState = won ? "won" : lost ? "lost" : closed ? "closed_other" : "open";

      // A closed event is a decision, and the row it lands on is a money input rather
      // than a label (see closedStateAgreesWithRecord above): the ledger's debit loop
      // skips a dispute that reads won, its credit loop pays only a won one, and the win
      // arm below clears the order's loss record, its stamp and its disputed refund
      // state. So a closed event that disagrees with the decision already recorded is
      // refused here, before any of those writes, and only recorded. That is deliberate,
      // not a missed update: applying it would clear a loss the bank took, credit a debit
      // already written, and unblock shipping, on nothing but a stale or replayed
      // delivery. charge.dispute.funds_reinstated is the only event that takes a loss off
      // a dispute, and it does not come through this arm.
      //
      // One contradicting order refuses the event for every order of the payment: the
      // writes below are per payment intent, not per order, and half a close is worse
      // than none - the rows would then disagree about the same dispute.
      const now = new Date();
      const providerAmountMinor = Number.isFinite(Number(dispute.amount))
        ? Math.max(0, Math.round(Number(dispute.amount)))
        : null;

      if (closed) {
        const recorded = await prisma.chargeback_disputes.findMany({
          where: { disputeId: dispute.id, orderId: { in: disputedOrders.map((o) => o.id) } },
          // The amount and the decision time ride along so a claim that has to be undone can
          // put the row back to what it was, not to a guess.
          // The marker rides along so a claim that has to be undone puts it back rather
          // than erasing a decision that is still unapplied.
          select: {
            orderId: true,
            state: true,
            decidedAt: true,
            providerAmountMinor: true,
            ordersWrittenAt: true,
          },
        });
        const contradicting = recorded.filter(
          (row) => !closedStateAgreesWithRecord(row.state, disputeState),
        );
        if (contradicting.length > 0) {
          const alreadyRecorded = contradicting
            .map((row) => `order ${row.orderId} records "${row.state}"`)
            .join(", ");
          logger.error(
            `Stripe ${event.type} ${dispute.id} on payment ${intentId} reports "${status}", but ${alreadyRecorded}, so it contradicts the decision already recorded and was not applied. Only charge.dispute.funds_reinstated takes a loss off a dispute. The dispute row, the orders' loss columns, the seller's wallet and the shipping gate are unchanged. Needs a person.`
          );
          // The Redis marker only makes Stripe's retry a no-op; it is not a record a
          // person reads. Every other needs-reconciliation branch in this file also puts
          // the event on the reconciliation queue, which is the hash an admin actually
          // looks at - without this the order sits in the wrong state, the retry is
          // swallowed, and the only trace of why is a log line.
          //
          // The record is written FIRST, and the marker last, because the record can fail:
          // it reads the queue before it writes, and a read it cannot trust is a refusal.
          // Marking the event answered before that record exists makes the retry a
          // duplicate of a refusal nobody wrote down, so the payment would never be looked
          // at again - the marker is the one thing that can swallow the retry.
          await recordReconciliation({
            eventId: event.id,
            intentId,
            kind: "dispute-closed-contradiction",
            orderIds: contradicting.map((row) => row.orderId),
          });
          await redis.set(`stripe-event:${event.id}`, "needs-reconciliation", "EX", 86400);
          return res.status(200).json({ received: true });
        }

        // The window opens here, before the claim, rather than after it returns.
        //
        // The claim is not one write: it loops over the payment's orders and commits one row at a
        // time, each an `updateMany` or a `create` on the bare client rather than inside this
        // transaction. So a throw partway through leaves the rows it reached claimed - state set,
        // `ordersWrittenAt: null` - and the rest untouched. That is a decision that exists and has
        // not been applied, which is exactly what the marker below describes, and it is why the
        // marker has to be set before the claim rather than after it.
        //
        // Moving it back after the claim is not a tidy-up, it is the case going dark: the catch
        // below reads this flag to queue a decided-but-unapplied close, and on a partial claim the
        // claim throws, so a marker assigned on return is never assigned and nothing is queued for
        // the rows that were already decided. The sweep selects decided rows with a pending marker,
        // so a claim failure with no marker is invisible to it.
        //
        // The cost is the other direction and it is accepted: a throw before anything is claimed
        // produces a record about a decision that does not exist. A person's first move on that
        // record - look at the dispute rows and finish or reverse the decision - is the same either
        // way, and a false negative on a partial claim is the worse of the two errors.
        //
        // This does not diagnose the chargeback write failure measured on 2027-01-01: its stack
        // names syncSellerLedgerForOrder inside the order transaction, not this function.
        closedDecisionAwaitingWrites = {
          eventId: event.id,
          intentId: intentId ?? null,
          orderIds: disputedOrders.map((order) => order.id),
        };

        // Row 1523. The read above decides, and until this write it did not bind: two closed
        // events with different ids both read the row while it said "open" and both wrote, so the
        // record, the orders' loss columns, their refund state and the wallet each took the last
        // writer. The claim writes the decision over exactly the states that were read, before
        // anything on the order moves, so the loser of that race writes nothing at all.
        const overtaken = await claimDisputeDecision({
          orderIds: disputedOrders.map((order) => order.id),
          recorded,
          disputeId: dispute.id,
          paymentIntentId: intentId,
          state: disputeState,
          decidedAt: now,
          providerAmountMinor,
        });
        if (overtaken.length > 0) {
          const nowRecords = overtaken
            .map((row) => `order ${row.orderId} records ${row.state ? `"${row.state}"` : "nothing"}`)
            .join(", ");
          logger.error(
            `Stripe ${event.type} ${dispute.id} on payment ${intentId} reports "${status}", but by the time its decision was written ${nowRecords}: another decision on this dispute landed between the read and the write, so this event was not applied. The dispute row, the orders' loss columns, the seller's wallet and the shipping gate keep the decision that did land. Needs a person.`
          );
          await recordReconciliation({
            eventId: event.id,
            intentId,
            // Row 1597: not the kind the read's own refusal uses. The queue prints a kind as
            // "Why it is queued: <kind>.", so one label for both would tell whoever reads it
            // that the record contradicted the event when the record was only overtaken - two
            // different things to check, and the sentence is the only routing there is.
            kind: "dispute-closed-overtaken",
            orderIds: overtaken.map((row) => row.orderId),
          });
          // After the record, for the same reason as the contradiction above: the record can
          // refuse, and a marker written before it would answer the retry as a duplicate.
          await redis.set(`stripe-event:${event.id}`, "needs-reconciliation", "EX", 86400);
          return res.status(200).json({ received: true });
        }

      }

      // The dispute itself, recorded per order before anything reads the money.
      //
      // Both chargeback arms of the seller ledger are planned from these rows, and a
      // dispute the record does not name is a dispute whose debit and credit cannot be
      // told apart from another one's on the same order (rows 1434, 1437). One row per
      // order because a payment can carry several, and each order carries its own share
      // of the loss.
      //
      // A created event only fills the amount in. A redelivery of it must not put a
      // dispute the bank has already decided back to "open": the debit would be planned
      // again, and the credit a win owes would never be written because the row would no
      // longer say the dispute was won.
      // The closed arm has written its rows already, in the claim above and before the order
      // writes that claim gates. Do not write closed decisions here a second time.
      const recordDispute = async (client: Prisma.TransactionClient) => {
        let opened = 0;
        for (const disputed of disputedOrders) {
          await client.chargeback_disputes.upsert({
            where: { orderId_disputeId: { orderId: disputed.id, disputeId: dispute.id } },
            create: {
              orderId: disputed.id,
              disputeId: dispute.id,
              paymentIntentId: intentId,
              state: disputeState,
              providerAmountMinor,
            },
            update: reinstated
              ? // Row 1455: the bank returned the money, so the row has to say the dispute
                // was won - the ledger's credit loop takes only a dispute that reads "won"
                // (seller-ledger-write.ts:685), and a row left at "lost" is a debit nobody
                // ever credits back, which is the loss this event exists to undo. Written
                // unconditionally rather than through a state filter: a redelivery of the
                // reinstatement finds the row already "won", and a filter that refused that
                // would turn a replay into a refusal. A created event still only fills the
                // amount in.
                { state: disputeState, providerAmountMinor }
              : { providerAmountMinor },
          });

          // The order's own log gets the fact, once per dispute. Until this write the fold
          // had a `chargeback_opened` arm and nothing in the tree could reach it: the state
          // was in the type and never on a row, so a page could say "disputed" and no order
          // ever did.
          //
          // The key is the dispute, because a dispute opens once and `charge.dispute.created`
          // is redelivered routinely: the courtesy read finds the row this wrote and moves
          // nothing, and the unique index on the key refuses a second delivery that races the
          // first. It cannot fire twice for one dispute, and it does not fire for a
          // reinstatement - that is a win, not an opening.
          if (!closed && !reinstated) {
            const recorded = await recordOrderEventIn(
              client,
              {
                orderId: disputed.id,
                kind: "chargeback_opened",
                actorType: "provider",
                discriminator: `dispute:${dispute.id}`,
                data: { disputeId: dispute.id, amountMinor: providerAmountMinor },
              },
              { where: { id: disputed.id }, data: {} },
            );
            opened += recorded.count;
          }
        }
        return opened;
      };

      const writes = {
        intentId,
        dispute,
        // Read off `disputeState`, which is the one place this handler maps the provider's
        // status to an outcome, rather than from `closed` and `won` again: a created event
        // opens a dispute and decides nothing, a reinstatement is the win it is read as above,
        // and a close that is neither a win nor a loss comes here as a loss because nothing
        // says the money came back.
        decision:
          disputeState === "open" ? "open" : disputeState === "won" ? "won" : "lost",
        now,
        disputedOrders,
      } satisfies Parameters<typeof applyClosedDisputeWrites>[0];

      // For an opening, the dispute record, order writes and debit land together.
      // A failed write leaves the webhook claim retryable, not processed.
      if (reinstated) await recordDispute(prisma);
      const { blocked, blockedOrderIds, synced, opened } = disputeState === "open"
        ? await prisma.$transaction(async (tx) => {
            // One dispute is one provider outcome for the whole payment. An old
            // opening must not put the hold back after that dispute was decided,
            // including on an order this delivery finds for the first time.
            const decisions = await tx.chargeback_disputes.findMany({
              where: { paymentIntentId: intentId, disputeId: dispute.id, state: { not: "open" } },
              select: { orderId: true },
            });
            if (decisions.length > 0) return { blocked: 0, blockedOrderIds: [], synced: [], opened: 0 };
            const opened = await recordDispute(tx);
            return { ...await applyClosedDisputeWrites(writes, tx), opened };
          }, { maxWait: 5000, timeout: 15000 })
        : { ...await applyClosedDisputeWrites(writes), opened: 0 };

      // The decision has been applied to the orders, so the marker that says it never was
      // comes off. Written after the wallet sync and before the notices: a throw from here
      // on is not a decided-but-unapplied close, and the catch below would queue it as one
      // if the marker were still pending. The write is conditional on the marker still
      // being pending, so its count is the evidence of who completed the decision - a
      // redelivery racing another writer reads zero, and nothing is taken off a row that
      // writer already finished.
      if (closed) {
        const marked = await markDisputeOrdersWritten({
          disputeId: dispute.id,
          orderIds: disputedOrders.map((order) => order.id),
          now,
        });
        if (marked.marked === 0) {
          logger.warning(
            `[stripe] the decision on dispute ${dispute.id} for payment ${intentId} was already marked as written when this event finished applying it, so another writer completed the same decision first and this event did not mark it.`
          );
        }
      }

      // Everything the decision gated has landed, so a throw from here on - the notices, the
      // processed marker - is not a decided-but-unapplied close and must not be queued as one.
      closedDecisionAwaitingWrites = null;
      // Row 1636. A reinstatement clears the order's refund state and syncs the seller's
      // wallet, and that was the whole of it: the refund the loss interrupted had nothing to
      // re-open it, so the buyer kept waiting for money nobody would send. The obligation row
      // the loss stranded is re-opened here - only for the orders this decision actually
      // cleared, only when the drain could still close them, and only once per dispute, which
      // is what the dispute id inside the claim buys.
      //
      // This arm is not atomic, and the window is stated rather than papered over. The win
      // writes above have committed; if this re-open throws, the orders are cleared and the
      // obligation is still drained, and no redelivery of this event re-derives it - the Redis
      // marker makes Stripe's retry a no-op. That case is not left to a log line: it goes on
      // the reconciliation queue, the list a person actually works, and the refund queue owns
      // it from there. No screen re-opens the row yet: the function above is called only from
      // this webhook arm, so the notice for this kind says the obligation is still closed and
      // that no screen can re-open it, rather than telling the person to refund at the provider -
      // which would leave the obligation closed and erase the record of what the buyer is owed.
      if (reinstated && blockedOrderIds.length > 0) {
        try {
          const reopened = await reopenRefundObligationForClearedLoss(prisma, {
            orderIds: blockedOrderIds,
            disputeId: dispute.id,
            now,
          });
          if (reopened.reopened.length > 0 || reopened.skipped.length > 0) {
            const sessions = reopened.reopened
              .map((row) => `${row.sessionId}: ${row.outcome}`)
              .join(", ");
            logger.warning(
              `[stripe] dispute ${dispute.id} reinstated on payment ${intentId}: re-opened the refund obligation for ${reopened.reopened.length} session(s) (${sessions || "none"}), left ${reopened.skipped.length} order(s) alone.`
            );
          }
        } catch (reopenError: any) {
          logger.error(
            `[stripe] dispute ${dispute.id} reinstated on payment ${intentId}: the win writes landed but the refund obligation could not be re-opened (${reopenError?.message}). The refund the loss abandoned is still stranded and a person has to pick it up.`
          );
          await recordReconciliation({
            eventId: event.id,
            intentId,
            kind: "refund-obligation-reopen-missed",
            orderIds: blockedOrderIds,
          });
        }
      }

      // The other half of the same reinstatement, and it has to be a second call rather
      // than an arm inside the one above: the two answer different questions and their
      // populations do not overlap. The re-open above is about the session's obligation,
      // and it is handed the orders whose refund state this win cleared. A case's hand
      // refund is not a session obligation and a lost chargeback never marked the order
      // "disputed", so on this shape `blockedOrderIds` is empty, the re-open is never
      // entered, and the refund the case decided stays closed to a person in both
      // directions. It is passed the payment's orders, which is the population this
      // decision is about, and it decides for itself which of them carry a case.
      if (reinstated) {
        const paymentOrderIds = disputedOrders.map((order) => order.id);
        try {
          const repriced = await repriceCaseRefundForReinstatedLoss(prisma, {
            orderIds: paymentOrderIds,
            disputeId: dispute.id,
            now,
          });
          if (repriced.repriced.length > 0) {
            const cases = repriced.repriced
              .map((row) => `${row.caseId} on ${row.orderId} for ${(row.amountMinor / 100).toFixed(2)} EGP`)
              .join(", ");
            logger.warning(
              `[stripe] dispute ${dispute.id} reinstated on payment ${intentId}: put the case's hand refund back as owed on ${repriced.repriced.length} order(s) (${cases}), so it can be settled again. Left ${repriced.skipped.length} order(s) alone.`
            );
          }
          // One line per skipped order, because a skipped order is exactly the row that stays
          // closed to the settle route: the count alone says something was left behind without
          // saying which row or why, and the reason is the whole of what a person needs to
          // decide whether to act. The reasons are the arm's own, each distinct.
          for (const left of repriced.skipped) {
            logger.warning(
              `[stripe] dispute ${dispute.id} reinstated on payment ${intentId}: left order ${left.orderId} alone - ${left.why}`
            );
            // A log line is read once and scrolls; a record waits for a person and repeats
            // daily until the payment is settled. Only the refusals that leave the reservation
            // owed are recorded - a case that moved on, a decision that changed, or a decision
            // already settled is the answer itself, and a record there would ask a person to
            // undo a move somebody made on purpose. Keyed on the event AND the order: a payment
            // can have several orders, and keyed on the event alone the second refusal would
            // overwrite the first and lose the order a person has to open.
            if (left.reason && REPRICE_REFUSALS_A_PERSON_SEES.has(left.reason)) {
              try {
                await recordReconciliation({
                  eventId: `${event.id}:case-refund-refused:${left.orderId}`,
                  intentId,
                  kind: "case-refund-reprice-refused",
                  reason: left.reason,
                  orderIds: [left.orderId],
                });
              } catch (recordError: any) {
                // The queue is Redis and this arm has already written the win. Losing the
                // record must not lose the log line with it, so the failure is named here and
                // the refusal above stays the only record of it.
                logger.error(
                  `[stripe] dispute ${dispute.id} reinstated on payment ${intentId}: could not queue the refusal on order ${left.orderId} for a person (${recordError?.message}); the line above is the only record of it.`
                );
              }
            }
          }
        } catch (repriceError: any) {
          // What a person can and cannot do here, said precisely, because a log line that
          // promises a hand route nobody has is worse than one that says there is none.
          // Nothing restores this reservation on its own, and the marker that makes a redelivery
          // a no-op is the EVENT's (`stripe-event:<id>`, written after this arm), not anything on
          // the decision row - `ordersWrittenAt` belongs to the closed arm and this path never
          // touches it. The record below escalates to a person once it is an hour old. No route
          // in the tree writes the reservation back: the reopen releases the reservation it finds
          // first, and that release refuses when the order records less than the decision, which
          // on this shape it usually does, so the reopen works only when the order still records
          // at least the decision's amount against it. A cancelled order cannot open a new case
          // at all (cases.ts:126 refuses the buyer's open, and there is no admin open route).
          logger.error(
            `[stripe] dispute ${dispute.id} reinstated on payment ${intentId}: the win writes landed but the case's hand refund could not be re-priced (${repriceError?.message}). Nothing restores that reservation on its own - a redelivery of this event is a no-op, because the handler marks the event processed (stripe-event:<id>) and a retry stops there - and this record escalates to a person once it is an hour old. No route in the tree writes the reservation back: the reopen releases the reservation it finds first, and that release refuses when the order records less than the decision, which on this shape it usually does, so the reopen works only when the order still records at least the decision's amount against it.`
          );
          // Keyed on the event AND the arm: both reinstatement arms can fail on one event, and
          // keyed on the event alone the second record would overwrite the first, losing the
          // label a person reads. Same payment and same instruction, so it costs the label only.
          await recordReconciliation({
            eventId: `${event.id}:case-refund-reprice-missed`,
            intentId,
            kind: "case-refund-reprice-missed",
            orderIds: paymentOrderIds,
          });
        }

        // The third shape the same event produces, and a second call for the same reason the two
        // above are separate: a case the chargeback closed is not a case waiting to be paid. The
        // loss wrote it manual_settled with refundCloseReason chargeback_closed_without_payout, so
        // the arm above skips it - it is looking for a reservation that went missing, not for a
        // closed case - and the settle route refuses a settled row. A win returns the money to the
        // shop, and the tree's own rule is that the refund is then owed again
        // (reconciliation-chargeback.ts:237). This puts the case back in front of a person with the
        // amount it already decided; it pays nothing, which is why it can run without a person
        // asking for it.
        try {
          const restored = await restoreCaseRefundClosedByChargeback(prisma, {
            orderIds: paymentOrderIds,
            disputeId: dispute.id,
            now,
          });
          if (restored.repriced.length > 0) {
            const cases = restored.repriced
              .map((row) => `${row.caseId} on ${row.orderId} for ${(row.amountMinor / 100).toFixed(2)} EGP`)
              .join(", ");
            logger.warning(
              `[stripe] dispute ${dispute.id} reinstated on payment ${intentId}: handed the refund a chargeback closed back to the refund queue on ${restored.repriced.length} order(s) (${cases}). Nothing was paid; the case reads manual_pending and the queue lists it.`
            );
          }
          // Only a refusal is worth a line here. The arm also walks every order this event names
          // that never had a chargeback-closed case, which is the ordinary shape of the
          // population, and those skips carry no reason.
          for (const left of restored.skipped) {
            if (left.reason) {
              logger.warning(
                `[stripe] dispute ${dispute.id} reinstated on payment ${intentId}: could not hand back the refund a chargeback closed on order ${left.orderId} - ${left.why}`
              );
            }
          }
        } catch (restoreError: any) {
          logger.error(
            `[stripe] dispute ${dispute.id} reinstated on payment ${intentId}: the win writes landed but a refund a chargeback had closed could not be handed back (${restoreError?.message}). The case stays settled and nothing pays it until a person reopens it and decides again.`
          );
          await recordReconciliation({
            eventId: `${event.id}:case-refund-restore-missed`,
            intentId,
            kind: "case-refund-restore-missed",
            orderIds: paymentOrderIds,
          });
        }
      }
      const total = disputedOrders
        .filter((order) => !DISPUTE_SETTLED_OR_OWED_STATES.has(order.refundStatus ?? ""))
        .reduce((sum, order) => sum + Number(order.total ?? 0), 0);
      const headline = reinstated
        ? "Chargeback funds returned"
        : won ? "Chargeback won" : lost ? "Chargeback lost" : closed ? "Chargeback closed" : "Chargeback opened";
      // Row 1455. The reinstatement sentence says the seller's debit is reversed, which is
      // a statement about the ledger and not about the bank. The sync above is the quiet
      // one: a write that cannot land is logged and this handler carries on, and nothing
      // re-derives a chargeback credit - the repair sweep's arms are earnings and refund
      // reversals - so a missing credit waits for the order's next transition or for a
      // person. The wallet is therefore read back here, the way the cash remittance route
      // reads its earning row back before it answers (controllers/order/wallet.ts:296), and
      // each receiver's sentence is built from what the rows say. A read that fails is not
      // a state: the copy then claims no reversal at all.
      let wallets: Map<string, ReinstatedWallet> | null = null;
      if (reinstated) {
        try {
          wallets = await readReinstatedWallets(synced.map((order) => order.id));
        } catch (readError: any) {
          logger.warning(
            `[stripe] could not read the wallet rows back for payment ${intentId}, so the notice does not say the debit is reversed: ${readError?.message}`
          );
        }
      }
      const reinstatedDetailFor = (audience: ReinstatedAudience, orders: Array<{ id: string }>) =>
        chargebackReinstatedDetail({
          intentId,
          unblocked: blocked,
          audience,
          orders: orders.map((order) => ({ id: order.id, state: wallets?.get(order.id) ?? null })),
        });

      const detail = reinstated
        ? reinstatedDetailFor("admin", synced)
        : won
        ? `The dispute on payment ${intentId} was won, so the money is back. Shipping is unblocked for ${blocked} order(s).`
        : lost
          ? `The dispute on payment ${intentId} was lost and the money is gone. ${blocked} order(s) stay blocked from shipping; settle the rest by hand.`
          : closed
            ? `The dispute on payment ${intentId} closed with status "${dispute.status}", which is not a clear win. ${blocked} order(s) stay blocked from shipping until you check it in Stripe.`
          : `The buyer's bank opened a chargeback on payment ${intentId} (${dispute.reason ?? "no reason given"}, ${(dispute.amount / 100).toFixed(2)} ${String(dispute.currency ?? "").toUpperCase()}). ${blocked} order(s) worth ${total.toFixed(2)} EGP are blocked from shipping until it is resolved.`;

      logger.warning(`[stripe] ${headline}: ${detail}`);

      // If Redis lost the processed key after commit, the order log still says
      // this opening has already been recorded. Do not send a second notice.
      if (disputeState !== "open" || opened > 0) try {
        const sellerIds = [
          ...new Set(disputedOrders.map((order: any) => order.shop?.sellerId).filter(Boolean)),
        ] as string[];
        const adminUser = await adminRecipient(logger);
        // One message per receiver, because on a reinstatement the wallet fact is per order:
        // a seller is told what their own orders hold, and the admin what the payment's do.
        // Every other arm's sentence is the same for everyone, which is what it was before.
        const notices = sellerIds.map((sellerId) => ({
          receiverId: sellerId,
          message: reinstated
            ? reinstatedDetailFor(
                "seller",
                synced.filter((order) => order.sellerId === sellerId),
              )
            : detail,
        }));
        if (adminUser) {
          notices.push({
            receiverId: adminUser.id,
            message: reinstated ? reinstatedDetailFor("admin", synced) : detail,
          });
        }
        for (const notice of notices) {
          await prisma.notifications.create({
            data: {
              title: headline,
              message: notice.message,
              creatorId: adminUser?.id ?? notice.receiverId,
              receiverId: notice.receiverId,
              redirect_link: `/dashboard/orders`,
            },
          });
        }
      } catch (notifyError) {
        logger.error(
          `Could not notify about ${headline} on payment ${intentId}: ${(notifyError as Error)?.message}`
        );
      }

      await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
      return res.status(200).json({ received: true });
    }

    // A refund made in the Stripe dashboard moved real money and left the
    // order untouched: it still said Paid, the shipping guard still let it out
    // and nobody was told. Stripe's event is the only record we get of it.
    if (String(event.type) === "charge.refunded") {
      const charge = event.data.object as Stripe.Charge;
      const intentId =
        typeof charge.payment_intent === "string"
          ? charge.payment_intent
          : charge.payment_intent?.id;

      if (!intentId) {
        logger.error(
          `Stripe charge.refunded ${charge.id} carries no payment_intent; no order could be matched. Needs reconciliation.`
        );
        await redis.set(`stripe-event:${event.id}`, "needs-reconciliation", "EX", 86400);
        return res.status(200).json({ received: true });
      }

      const refundedOrders = await prisma.orders.findMany({
        where: { paymentIntentId: intentId, isDeleted: false },
        select: {
          id: true,
          // The number the buyer is told: the refund notice names the order the way their
          // order page does, rather than by the id.
          orderNumber: true,
          total: true,
          status: true,
          refundStatus: true,
          refundedMinor: true,
          // The settled part of that figure. The partial write below adds to it in the same
          // guarded update as the figure itself, so the row says what left rather than only
          // what was committed (row 1099).
          refundSettledMinor: true,
          // The figure it stood at when this row's cap was written, so a reader can tell
          // money that settled since the cap from money that settled before it (row 1300).
          refundSettledBaseMinor: true,
          // What a person already has to send for this order, if anyone has priced
          // it. The unsettled-refund write below must not overwrite an amount that
          // was decided by something other than this handler.
          refundOwedMinor: true,
          userId: true,
          // The plan places a split pool in creation order, so the order that
          // absorbs a truncated remainder is the newest one by its real creation
          // time rather than by whatever the database returned first.
          createdAt: true,
          shop: { select: { sellerId: true } },
        },
      });

      if (refundedOrders.length === 0) {
        logger.error(
          `Stripe charge.refunded ${charge.id} is for payment ${intentId}, which matches no order. Money went back with nothing to act on - needs reconciliation.`
        );
        await redis.set(`stripe-event:${event.id}`, "needs-reconciliation", "EX", 86400);
        return res.status(200).json({ received: true });
      }

      // What the buyer was charged for one order: its goods plus the delivery copied onto it.
      // One spelling of the sum, shared with the plan's own cap, because the full-refund test, the
      // raise and the owed cap below all measure against the same figure - a charge is both, and a
      // cap of the goods alone leaves the delivery with nowhere to land.
      const chargedMinorOf = (order: { total?: unknown; shippingFeeMinor?: unknown }) =>
        chargedMinor({
          totalMinor: orderTotalMinor(order.total as any),
          shippingFeeMinor: Math.round(Number(order.shippingFeeMinor ?? 0)),
        });
      // One payment can cover several shops' orders, so the comparison is
      // against what the whole intent was worth rather than one order. A refund
      // for less than that says nothing about which order it belonged to, and
      // guessing would mark the wrong one refunded, so a partial refund changes
      // no order and asks a person to look.
      const intentTotalMinor = refundedOrders.reduce(
        (sum, order) => sum + chargedMinorOf(order),
        0,
      );
      const refundedMinor = Number(charge.amount_refunded ?? 0);
      const fullyRefunded = intentTotalMinor > 0 && refundedMinor >= intentTotalMinor;

      const changed = { count: 0 };
      // How an unsettled full refund was split, for the sentence below: the orders
      // the reconciliation job will settle from the provider's answer, and the ones
      // a person has to confirm.
      let settledByTheJob = 0;
      let confirmedByAPerson = 0;
      // Which orders a partial refund was recorded on, for the sentence below:
      // "no order was marked" is only true when nothing could place the money.
      let placedOn: string[] = [];
      // True when the plan placed money that every order already records, so
      // there is nothing to write and nothing to tell anyone.
      let planAddedNothing = false;
      // Money the refund list could not place on any order. Never dropped silently.
      let unplacedMinor = 0;
      // True when the orders record more than the charge says moved, which is a
      // different situation from money that no order had room for.
      let recordAhead = false;
      // True when the payment was marked for a person to look at.
      let markedUnattributed = false;

      // A charge that says it is refunded in full is asked one more question
      // before anything is written: are the refunds themselves settled? Stripe
      // counts a refund in `amount_refunded`, and sets charge.refunded, as soon as
      // the refund is created - a refund created pending or requires_action is in
      // that figure and can still fail. Read off the figure alone, this handler
      // marks every order "refunded", which stops the one thing that was watching
      // the refund (the reconciliation job only scans "pending") and tells the
      // buyer their money is back before it is.
      const refundsNow = fullyRefunded ? await readChargeRefundList(charge) : null;
      const unsettledStatuses = [
        ...new Set(
          (refundsNow ?? [])
            .filter(refundIsUnsettled)
            .map((refund: any) => String(refund?.status ?? "unknown"))
        ),
      ];
      // Failed and canceled refunds, the statuses no provider will settle: the money did
      // not move and will not move by itself. They are not in `unsettledStatuses`, which
      // is why the gate below cannot be a test on that list.
      const failedStatuses = [
        ...new Set(
          (refundsNow ?? [])
            .filter((refund: any) => refundSettlementOf(refund) === "not_moved")
            .map((refund: any) => String(refund?.status ?? "unknown"))
        ),
      ];
      // Money, not statuses. The charge's figure is what Stripe says came back, and this
      // gate opens when the refunds that actually moved cover it. Counting statuses
      // instead marked the orders refunded on a charge whose only refund had failed -
      // "not in flight" read as "settled" - and the money never reached the buyer. The
      // money test also keeps the shape that made the queue's own case necessary
      // (reconciliation-sweep.spec.ts:228): a charge whose failed refund was followed by
      // a full success still settles, because the succeeded refunds cover it.
      const movedRefundMinor = (refundsNow ?? [])
        .filter((refund: any) => refundSettlementOf(refund) === "moved")
        .reduce((sum: number, refund: any) => sum + Math.round(Number(refund?.amount ?? 0)), 0);
      // An empty list is left as it was: this change is about a refund the list does
      // contain and that did not move, not about the charge whose list arrived empty.
      const settledInFull =
        fullyRefunded &&
        refundsNow !== null &&
        (refundsNow.length === 0 || movedRefundMinor >= Math.round(refundedMinor));

      if (settledInFull) {
        // The refunds the charge says moved, and only those: an id recorded for a refund the
        // provider has not settled would let a later failure take off money this raise never
        // counted. They ride the raise because the money it records came from them, which is
        // what makes a failure of one of them able to take that money back off.
        const movedRefundIds = (refundsNow ?? [])
          .filter((refund: any) => refundSettlementOf(refund) === "moved")
          .map((refund: any) => String(refund?.id ?? ""))
          .filter((id: string) => id.length > 0);
        // Every order on the payment was refunded in full, so each one's own total
        // is what it has refunded. The charge's figure is the sum across all of
        // them, and writing it on each order told every order it had refunded the
        // lot: two orders on one charge each believed they were 100% refunded.
        //
        // Only what this can honestly mark: a disputed order keeps its dispute
        // (its own events resolve it) and one already recorded as refunded needs
        // no second write. The absent-field clause is there because Prisma on
        // Mongo does not match `notIn` against a missing refundStatus.
        for (const order of refundedOrders) {
          // The order's own money: its goods. The delivery on the charge is placed against the
          // charge by the plan, and never on this column - see refund-allocation.ts.
          const orderMinor = orderTotalMinor(order.total);
          // The amount is raised, never assigned. This order's own total is what
          // the write records, but the row can already hold more than that - a case
          // decision writes what the provider actually paid - and the figure here
          // comes from a read taken earlier in the webhook, so an absolute write
          // would lower a record that is ahead of it. raiseRefundedMinorToTotal
          // reads the field again inside this transaction and adds only the
          // difference.
          //
          // The fresh status read is the other half, and it is a different failure
          // from the amount: an order that moved to "refunded" or "disputed"
          // between the webhook's read and this write must be left alone, not have
          // its amount raised under it. A dispute in particular is settled by its
          // own events, and adding money to the record while it is open states
          // something about the outcome before it has one.
          const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            const fresh = await tx.orders.findUnique({
              where: { id: order.id },
              select: { refundStatus: true },
            });
            const status: string | null = fresh?.refundStatus ?? null;
            // Row 4376. `unverified` is the one status that says nobody has confirmed this payment
            // yet - a person has to look at it - and this arm is the one built for "the money has
            // settled". The two meet because of how the arm decides that: the charge's refund list
            // is read, and an empty one settles the charge in full. An unverified row is exactly the
            // row whose list says nothing, so it walked through the arm built for the opposite
            // state, had its figure raised to the order's whole total and was stamped "refunded" -
            // the one status a person was still holding.
            //
            // Row 4221 decided this row in the partial path, and the decision holds here: the flag
            // stays, the provider's report goes on a column of its own, and a person settles it. So
            // neither the raise nor the status write happens - and the row is not left silent
            // either: the report is recorded here, in this transaction, on a where that requires the
            // flag so the write cannot clear it. It is the same field row 4221 writes, for the same
            // reason: a sender must be able to see the provider's answer, and the operator's
            // sentence in `refundNote` is the escalation's to own.
            if (status === "unverified") {
              await tx.orders.updateMany({
                where: { id: order.id, refundStatus: "unverified" },
                data: { refundProviderReportedAt: new Date() },
              });
              return { count: 0 };
            }
            // The same three states the recorder next door refuses to overwrite, and for the same
            // reason: "refunded" and "disputed" are other writers' outcomes, and `manual_pending`
            // is a case's own money - it has recorded the amount a person is about to pay, and its
            // route is what settles it. This list used to be the first two, so a provider refund
            // that settled in full raised the figure, stamped "refunded" and cleared the case's
            // reservation and its note from a webhook that never read the case.
            if (status && status !== "manual_pending" && (REFUND_SETTLED_ELSEWHERE as readonly string[]).includes(status)) {
              return { count: 0 };
            }
            // A case owns a `manual_pending` row: it recorded the amount a person is about to
            // pay, and its settle route is what closes it. This webhook writes none of the three
            // things that belong to that claim - the status, the reservation, the note - but it
            // does record the money that moved, because the money is a fact about the payment and
            // not a claim about the case. Without that record a provider refund on a row a person
            // was working left no trace at all: the row said a hand payout was owed, the log said
            // nothing had settled, and the case could be neither closed nor audited. The raise
            // below writes the marker and appends the `refund_settled` event, whose `full` flag is
            // what the settle route reads to find out the provider has already paid.
            const caseOwnsTheRow = status === "manual_pending";
            const raised = await raiseRefundedMinorToTotal({
              tx,
              orderId: order.id,
              totalMinor: orderMinor,
              // The identity this raise records when the charge named no refund: the payment and the
              // charge's own cumulative, which is the figure `refundedMinor` is written from.
              paymentIntentId: (charge as any)?.payment_intent ?? null,
              guard: status === null
                ? { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }
                : { refundStatus: status },
              refundIds: movedRefundIds,
              // What the refunds themselves were for, summed over the ones the charge says moved.
              // The raise caps what it moves at the room the order had left, so a refund larger than
              // that room lands here as a smaller movement; the failure that follows names the
              // refund's own figure, and this is the number the release has to match it against.
              refundMinor: movedRefundMinor,
            });
            if (!raised.ok) return { count: 0 };
            // The money is on the log and the marker. The claim stays with the case, so the
            // status write below is the one thing skipped here.
            if (caseOwnsTheRow) return { count: 1 };
            const marked = await tx.orders.updateMany({
              where: {
                id: order.id,
                AND: [{
                  OR: [
                    { refundStatus: { notIn: [...REFUND_SETTLED_ELSEWHERE] } },
                    { refundStatus: { isSet: false } },
                  ],
                }],
              },
              data: {
                refundStatus: "refunded",
                // The queue now prices a pending row, so a refund that lands here
                // after it was priced would keep an amount to send on a row that
                // owes nothing. Cleared the way the settle route and the case path
                // clear it.
                refundOwedMinor: null,
                refundSettledBaseMinor: null,
                refundNote: null,
                updatedAt: new Date(),
              },
            });
            // The reversal commits with the status that stops the reservation hold. Written
            // here rather than after the commit, because the hold dropping and the debit
            // landing have to be one commit: between them the shop reads the seller's share
            // as available when it is not, and a payout can be asked for in that window.
            // A write that cannot land throws, the status write rolls back with it, and
            // Stripe's redelivery of the same event re-runs the pair under the same keys.
            if (marked?.count === 1) {
              await syncSellerLedgerInTransaction(order.id, tx, {
                refundEventId: refundEventIdOf(refundsNow),
                refundSettled: true,
              });
            }
            return marked;
          });
          changed.count += result.count;
          if (result.count > 0) {
            // The money is back on this order, so the seller's ledger owes the
            // reversal now. The key is the provider refunds themselves: one
            // identity per refund, sorted and joined, so a second partial refund of
            // the same payment produces a different set and its own row, while a
            // replay of the same webhook produces the same set and writes nothing.
            await syncSellerLedgerQuietly(order.id, logger, {
              refundEventId: refundEventIdOf(refundsNow),
              refundSettled: true,
            });
          }
        }
      } else if (fullyRefunded) {
        // The charge says the whole amount came back, but the refunds say it has
        // not - or they could not be read at all, and "cannot tell" is not "the
        // money is back". The orders are recorded as waiting on the refund rather
        // than refunded: "pending" is the state the reconciliation job keeps
        // checking and the refund queue prices, so the money is still somebody's to
        // finish, and the order is blocked from shipping either way. refundedMinor
        // is deliberately not written - it is what a case decision caps itself at,
        // and the money has not moved.
        // A refund that did not go through is not a refund on its way, and what happens to
        // it next depends on who is watching the row. A cancelled order's row is the one the
        // refund sweep selects: settlePendingRefund asks refundAlreadyIssued with no options,
        // takes "not-issued" for the answer it is, and sends its own attempt on its backoff,
        // and the day-old branch hands the payment to a person if that keeps failing. The
        // question itself never sends: refundAlreadyIssued repairs only when a caller asks it
        // to, which is why the sweep's check and this catch cannot issue a second refund on a
        // first one that may have landed. A refund on an order that was not cancelled has no
        // sweep behind it, so a person is the only thing that will settle it.
        //
        // Neither sentence says "contact the buyer for another way to pay". That is the
        // advice for the state after the retries are spent, and nothing here can tell that
        // state from the first failure - the sweep overwrites this note with the provider's
        // last words on each failed attempt, and prefixes what survives when it hands over.
        const failedWhy = (watched: boolean) =>
          watched
            ? `A refund on this payment did not go through at the provider (${failedStatuses.join(", ")}), so the money has not reached the buyer. The refund sweep retries it on its backoff, and a payment it keeps failing on comes to a person with the last note written on it.`
            : `A refund on this payment did not go through at the provider (${failedStatuses.join(", ")}), so the money has not reached the buyer. Nothing retries a refund on an order that was not cancelled, so a person has to settle this payment.`;
        const why =
          refundsNow === null
            ? "Stripe reports this payment refunded in full, but its refund list could not be read, so the money is not recorded as back."
            : `Stripe has a refund on this payment that has not settled (${unsettledStatuses.join(", ")}), so the money is not back yet.`;
        for (const order of refundedOrders) {
          // What the shop owes back is the goods: the delivery is the platform's, so it cannot be
          // part of the figure a person is asked to send for this order.
          const orderMinor = orderTotalMinor(order.total);
          // Which state to write is decided by who watches it. The reconciliation
          // job only sweeps orders that are Cancelled with refundStatus "pending",
          // so a paid order parked on "pending" would sit where nothing looks at
          // it, and "cannot tell" would quietly become "nobody will". A cancelled
          // order gets "pending" and the job settles it from the provider's answer;
          // any other order gets "manual", which the refund queue lists and where
          // the settle route asks the provider before it records anything - so the
          // refund cannot be paid out by hand on top of a refund that is still
          // coming.
          const watchedByTheJob = order.status === "Cancelled";
          // An amount already on the row is not this handler's to change. The
          // order's total is all this handler can compute, and writing it over an
          // amount something else recorded - a case's agreed figure, or the price
          // the queue put on the row - turns a decided number into the whole order.
          // No cast: the read above selects this field, so the generated type carries it.
          const recordedOwed = order.refundOwedMinor;
          const owesNothingYet = recordedOwed === null || recordedOwed === undefined;
          const result = await prisma.orders.updateMany({
            where: {
              id: order.id,
              AND: [{
                OR: [
                  // "manual_pending" is a case decision's own state: the case holds
                  // the agreed amount and its own settle route, and its write is
                  // guarded on that exact status. Rewriting the row here moved it out
                  // from under the case, which then matched nothing when it went to
                  // settle and recorded a settlement it had not written - and a
                  // provider refund that later failed left the full total payable by
                  // hand on top of the refund the case had already decided.
                  { refundStatus: { notIn: ["refunded", "disputed", "manual_pending", "unverified"] } },
                  { refundStatus: { isSet: false } },
                ],
              }],
            },
            data: {
              refundStatus: watchedByTheJob ? "pending" : "manual",
              // A state is being written, so the refusal stamp it might have carried goes with the
              // old one: neither arm here is a provider refusing this refund, and a stamp left
              // behind would pair with the `manual` arm and tell the buyer a refusal nobody made.
              refundProviderRefusedAt: null,
              // The kind is the other half of that record and goes with it. Left behind it is the
              // same defect from the side the stamp cannot cover: `providerRefusalOf` asks the kind
              // FIRST, so a row whose refusal was erased here would still answer "the provider
              // refused this", and a refused check would still put the check sentence on a row this
              // write has just decided nobody refused.
              refundRefusalKind: null,
              // The "confirm it at the provider" tail is for a refund that is still on its
              // way. A refund that did not go through has nothing at the provider to
              // confirm, so it gets the sentence that names what will actually happen to it.
              refundNote:
                failedStatuses.length > 0
                  ? failedWhy(watchedByTheJob)
                  : watchedByTheJob
                    ? why
                    : `${why} A person has to confirm it at the payment provider before this order is settled.`,
              // A figure is written only when the provider's list was read. `refundedMinor`
              // on this row is exactly what that list would have corrected, and when the list
              // could not be read it is the one figure this handler knows to be unverified:
              // pricing a cap from it puts a definite amount owed in front of a person who is
              // about to send money, derived from the read that failed. The reader above
              // refuses to guess and logs "rather than guessing" - this write would have been
              // the guess. A queued row with no owed figure is a shape the queue already
              // carries (the cancel path queues one), so the note above and the settle route's
              // own provider read answer the absence.
              ...(owesNothingYet && refundsNow !== null
                ? {
                    // Priced by this route from the row, not chosen by a person, and written
                    // beside the figure so a cap and its provenance are one statement.
                    refundOwedMinor: Math.max(
                      0,
                      orderMinor - Math.round(Number(order.refundedMinor ?? 0))
                    ),
                    refundOwedSource: "cap",
                    // The marker this cap is measured from, taken from the same row the
                    // cap's own refundedMinor came from (row 1300). A separate read is a
                    // second instant: a settlement landing between the row load and that
                    // read leaves the cap priced on one figure and the base recording
                    // another, and the reader then overstates what is owed by exactly that
                    // settlement. This row's read selects refundSettledMinor, so the two
                    // figures are from one instant and no extra query is needed.
                    refundSettledBaseMinor: Math.max(0, Math.round(Number((order as any).refundSettledMinor ?? 0))),
                  }
                : {}),
              updatedAt: new Date(),
            },
          });
          if (result.count === 1) {
            if (watchedByTheJob) settledByTheJob += 1;
            else confirmedByAPerson += 1;
          } else {
            // The guard matched nothing, which for this write means the row is one
            // this handler must not touch: a case owns it ("manual_pending"), or it
            // is already refunded or disputed. The row is left exactly where it is,
            // and the event is written down with the order's own state, because a
            // silent skip and a write that landed read the same in the log.
            logger.warning(
              `[stripe] charge.refunded ${charge.id}: order ${order.id} was left alone. Its refund is ${String(order.refundStatus ?? "unset")}, which a case or another writer owns, so the provider's unsettled refund was not recorded on it.`
            );
            // Row 4221: the `unverified` row is the one this guard skips for a reason of its own -
            // the flag says a person has to look at the payment, and a write that settled the refund
            // here would trade a silent no-op for a silent decision. What the row could not say is
            // that the provider reports the money back: it stood still while the event was
            // acknowledged, so the outcome is written on the row and the flag is kept.
            //
            // The where requires the flag, which is what makes this write unable to clear it: it can
            // land only on a row that still answers `unverified`. The column is not `refundNote`
            // either - that column is the sentence a person reads as the reason the row is waiting,
            // and the escalation owns it: since row 4378 it finds its rows by excluding the one
            // sentence it writes, so any other sentence here would stand in front of an operator as
            // the wrong diagnosis until the next pass replaced it with its own.
            if (order.refundStatus === "unverified") {
              await prisma.orders.updateMany({
                where: { id: order.id, refundStatus: "unverified" },
                data: { refundProviderReportedAt: new Date() },
              });
            }
          }
          changed.count += result.count;
        }
      } else {
        // A partial refund still has to be recorded, and where it goes is decided
        // by the refund list rather than by the charge's running total. Stripe only
        // puts `refunds` on a charge when the request expands it, so the payload
        // usually has none and the list is read once here, outside any write, with
        // one attempt and a timeout: a slow provider must not hold the webhook open.
        // No list means no attribution, and the payment is marked for a person
        // rather than guessed at.
        // The raw list is kept, not only the allocatable one: whether the money has
        // actually moved is a question about the same refund objects the plan was
        // built from (readChargeRefundList says so), and a second read could see a
        // different list. keepRefunds narrows the same objects for the plan.
        const rawRefundsForPlan = await readChargeRefundList(charge);
        const refundsForPlan = rawRefundsForPlan === null ? null : keepRefunds(rawRefundsForPlan);
        const partialRefundEventId = refundEventIdOf(refundsForPlan);
        // The refunds whose money actually moved, read from the raw list rather than from the
        // narrower one the plan was built from: a refund the plan could not keep still moved if
        // the provider says it did, and both the marker's claim and the "this order is refunded
        // in full" promotion below are questions about the money, not about what fitted the plan.
        // A refund that is pending or requires_action has not moved - Stripe counts it in
        // amount_refunded as soon as it is created, so a figure it contributed is money on its
        // way, not money back - and neither has one that failed or was canceled.
        const settledRefundIds = new Set(
          (rawRefundsForPlan ?? [])
            .filter((refund: any) => refund?.status === "succeeded")
            .map((refund: any) => String(refund?.id ?? ""))
            .filter((id: string) => id.length > 0)
        );
        const asPlanInput = (orders: typeof refundedOrders) =>
          orders.map((order) => ({
            id: order.id,
            totalMinor: orderTotalMinor(order.total),
            shippingFeeMinor: Math.round(Number((order as any).shippingFeeMinor ?? 0)),
            refundedMinor: Math.round(Number(order.refundedMinor ?? 0)),
            settledMinor: settledMinorOf(order),
            createdAt: (order as any).createdAt ?? new Date(0),
          }));
        // Each order's own total, for deciding when a partial-refund event has in
        // fact refunded one order of the payment in full.
        const totalById = new Map<string, number>(
          asPlanInput(refundedOrders).map((order) => [order.id, order.totalMinor])
        );
        // The same totals in the units the order row carries them in: refundRecord is
        // the one writer of a refund's fields and it takes the order's own total.
        const totalMajorById = new Map<string, number>(
          refundedOrders.map((order: any) => [order.id, Number(order.total ?? 0)])
        );
        // The marker and the status each order had when the plan was built. The write below
        // adds the difference the plan placed, so it has to know whether the row already
        // carries a marker - in which case the marker increments - or not, in which case
        // this is its first one.
        const markerById = new Map<string, number | null>(
          refundedOrders.map((order: any) => [order.id, order.refundSettledMinor ?? null])
        );
        const statusById = new Map<string, string | null>(
          refundedOrders.map((order: any) => [order.id, order.refundStatus ?? null])
        );
        let plan = refundsForPlan ? planRefundAllocation(asPlanInput(refundedOrders), refundsForPlan) : null;

        // The plan is built from the values read above, and the refund list is a
        // round trip to Stripe. A case decision can record money on the same order
        // in that gap, so a write of the plan's absolute target would take the
        // order's figure DOWN and re-open its cap by the difference, which makes
        // money already refunded payable again. Every write is therefore guarded on
        // the value the plan was built from. A guard that matches nothing means
        // someone wrote first: the plan is rebuilt from a fresh read, once. If that
        // write conflicts too, nothing is claimed as placed and the payment is held.
        //
        // What this event writes, and how much money each write records as settled.
        //
        // `addedMinor` is what the plan raises the committed figure by, and it is zero when
        // the order already carries the money as a reservation: a case decision records the
        // amount it is about to pay before anything leaves, so a provider refund of that
        // amount lands on a row whose figure already holds it. Zero added is not zero moved
        // - the refund list placed the money on this order - and the settled marker is the
        // column that says so. Keeping the write to allocations that add a figure left those
        // rows at a marker of zero with the money gone, and the hand payout is priced from
        // that marker (caseHandRefundPrice), so it paid the decision again over the
        // provider's refund.
        //
        // So the write runs for an allocation that moves money the marker has not counted
        // yet, and records what moved rather than what was added. On an allocation that adds
        // nothing, the money is the refund list's own figure for this order less the marker
        // already on it, so a redelivery of the same event writes nothing.
        const refundAmountById = new Map<string, number>(
          (refundsForPlan ?? []).map((refund) => [
            String(refund.id ?? ""),
            Math.max(0, Math.round(Number(refund.amountMinor ?? 0))),
          ])
        );
        const plannedWrites = (planned: AllocationPlan) =>
          planned.allocations
            .map((allocation) => ({
              allocation,
              // The money that moved, from the provider's own figure for this order less what the
              // marker already counted. One formula for both arms.
              //
              // This used to take `allocation.addedMinor` whenever it was above zero, and that arm
              // under-counted by construction: `addedMinor` is the target less what the row already
              // carried, so a row holding 150 of a 300 order that takes the provider's 300 raises the
              // marker by 150 while 300 left the payment. The hand payout is priced from that marker
              // (`caseHandRefundPrice`), so the 150 the marker never saw was offered again - a second
              // payment of real money, on the arm where the row already carried part of the refund.
              // Measured on this handler: row at 150, provider refund 300, marker ended at 150 and the
              // price answered owed 150 over money that had already gone back. The adding arm is the
              // one that needed the other arm's arithmetic, not an exception to it.
              movedMinor: Math.max(
                0,
                placedByNamedRefundsMinor(allocation, refundAmountById) -
                  Math.max(0, Math.round(Number(markerById.get(allocation.orderId) ?? 0)))
              ),
            }))
            .filter((entry) => entry.movedMinor > 0);
        let toWrite = plan ? plannedWrites(plan) : [];
        // True when every write this event makes is the marker alone. `nothingNew`
        // reads it: a row whose committed figure already held the money was recorded
        // when that figure was written, so the marker moving is not news for a seller.
        let addedNoFigure = toWrite.every((entry) => entry.allocation.addedMinor === 0);
        let writeConflict = false;
        // What the plan wanted to add and the guard refused to write. This is the
        // figure a person reconciles against: the rebuilt plan's own unallocated
        // remainder says nothing about money that was planned and never written.
        let unrecordedMinor = 0;
        const allocationConflict = new Error("Partial refund allocation changed during the write");
        for (let attempt = 0; plan && attempt < 2; attempt += 1) {
          toWrite = plannedWrites(plan);
          unrecordedMinor = toWrite.reduce((sum, entry) => sum + entry.allocation.addedMinor, 0);
          addedNoFigure = toWrite.every((entry) => entry.allocation.addedMinor === 0);
          try {
            // The split is one decision across the payment. If any order or debit
            // fails, do not leave a partly posted split for the next plan to price again.
            if (toWrite.length > 0) await prisma.$transaction(async (tx) => {
              for (const { allocation, movedMinor } of toWrite) {
                const claimedIds = allocation.refundIds.filter((id: string) => settledRefundIds.has(id));
                // The id claim, decided in code from a read of the order rather than in the where.
                // Prisma's "does not contain" filter ANDs the $in with a `$ne $$REMOVE` guard, so it
                // excludes a document whose list field is absent - and an omitted String[] is absent
                // in the document, not empty, which is most rows. An id the order already counts, or
                // one the provider already reported failed, must not be counted again; that decision
                // belongs here, and the write stays a compare-and-set on the figure.
                //
                // A separate read rather than a widened one: this pass holds the allocation plan and
                // the marker figures, not the order rows themselves, so there is nothing here to
                // widen. It runs once per allocation that names ids, and only then.
                // The row as this write is about to meet it: the two id lists and the movements.
                // Read for every allocation that writes, not only the ones naming ids, because an
                // id-less movement is named by neither list and the amount is the only thing that
                // can identify it.
                const claimRow = await tx.orders.findUnique({
                  where: { id: allocation.orderId },
                  select: { refundSettledIds: true, refundFailedIds: true, refundSettledMovements: true, refundSettledMinor: true },
                });
                const settledIds: string[] = Array.isArray((claimRow as any)?.refundSettledIds) ? (claimRow as any).refundSettledIds : [];
                const failedIds: string[] = Array.isArray((claimRow as any)?.refundFailedIds) ? (claimRow as any).refundFailedIds : [];
                const namedInAList = claimedIds.some((id: string) => settledIds.includes(id) || failedIds.includes(id));
                // The lists cannot name a movement that carries no refund id, and a case that clears
                // an unattributed refund records the money that way. Only the proven match suppresses
                // - one id-less movement of this amount on this payment, and only when the amount is
                // the order's whole total - because refusing to record money that moved is the worse
                // direction on the counting arm. The payment is the charge's own, from the same event
                // as the refunds.
                const claim = countedMovementClaim({
                  movements: (claimRow as any)?.refundSettledMovements,
                  refundId: claimedIds.length === 1 ? claimedIds[0] : null,
                  amountMinor: movedMinor,
                  totalMinor: totalById.get(allocation.orderId) ?? 0,
                  markerMinor: Math.max(0, Math.round(Number((claimRow as any)?.refundSettledMinor ?? 0))),
                  paymentIntentId: (charge as any)?.payment_intent ?? null,
                });
                // Decided first, then said: the warning has to describe what this allocation actually did
                // with the money, and a row that already lists the refund id suppresses the count for a
                // reason the claim does not know about.
                const alreadyClaimed = namedInAList || claim.arm === "one";
                logMovementClaim({
                  where: "charge.refunded allocation",
                  orderId: allocation.orderId,
                  refundIds: claimedIds,
                  amountMinor: movedMinor,
                  claim,
                  decided: alreadyClaimed
                    ? namedInAList
                      ? "suppressed_by_id_list"
                      : "suppressed_by_movement"
                    : "counted",
                });
                if (alreadyClaimed) continue;
                // Whether this write moves the figure at all. An allocation that adds
                // nothing is here for the marker alone: the money is already on the row as
                // a reservation a case wrote, and the marker is what says it has since left.
                // That write must reach a case's row - it is how the hand payout is priced
                // as covered - so only the write that moves the figure is kept off rows
                // another writer owns.
                const movesTheFigure = allocation.addedMinor > 0;
                const figureWhere =
                  allocation.alreadyMinor === 0
                    ? {
                        // Prisma on Mongo does not match a plain 0 against a field that was
                        // never set, so an order with no figure on record needs its own arms.
                        OR: [
                          { refundedMinor: null },
                          { refundedMinor: { isSet: false } },
                          { refundedMinor: 0 },
                        ],
                      }
                    : { refundedMinor: allocation.alreadyMinor };
                // The marker this write increments, pinned to the figure the plan read it at. The
                // increment below is computed from that reading, so a settlement that lands in the
                // window raises the column alone and the increment lands on a figure that has
                // already moved: the row then claims more settled than ever moved, which is the
                // direction `caseHandRefundPrice` refuses a hand payout on but does not correct.
                // Pinned, that write matches nothing and the handler re-plans from the row that moved.
                const markerPin = sameNumberAsRead(
                  "refundSettledMinor",
                  markerById.get(allocation.orderId) ?? null,
                );
                // The marker this write leaves, kept so the event below states the money that moved
                // rather than recomputing it: the two figures have to be one number, or the log
                // disagrees with the column a hand payout is priced from.
                const markerBeforeMinor = Math.max(
                  0,
                  Math.round(Number(markerById.get(allocation.orderId) ?? 0)),
                );
                const markerWrite = settledMarkerFor({
                  currentMarker: markerById.get(allocation.orderId) ?? null,
                  statusBefore: statusById.get(allocation.orderId) ?? null,
                  amountMovedMinor: movedMinor,
                  committedTotalAfterMinor: allocation.targetMinor,
                  now: new Date(),
                  refundIds: claimedIds,
                });
                const written = await tx.orders.updateMany({
                  where: {
                    id: allocation.orderId,
                    // Each question carries its own OR, so they are joined rather than written as
                    // sibling keys: the figure the plan was built from, whether this row is another
                    // writer's to close (row 888), and the marker this write increments. A sibling
                    // key would let one OR overwrite the other, which is the shape row 2589 fixed.
                    AND: [
                      figureWhere,
                      ...(movesTheFigure
                        ? [notOwnedByAnotherWriter(REFUND_FIGURE_OWNED_BY_ANOTHER_WRITER)]
                        : []),
                      markerPin,
                    ],
                    // The claim, on the ids this allocation placed and the provider says moved:
                    // an id already counted or already failed cannot be counted again, which is
                    // what makes a redelivered charge.refunded write nothing.
                    // Prisma's list filters have no `not`, so the refusal is a top-level NOT:
                    // an id already counted, or already reported failed, cannot be counted again.
                    // No id clause: the claim is decided above, from the row this event just read.
                  },
                  data: {
                    // The figure, and only on the allocation that adds one: a write that adds
                    // nothing is here for the marker alone, because its figure already holds
                    // this money and re-stating it is an increment of zero under a guard that
                    // has to keep matching.
                    ...(allocation.addedMinor > 0 ? { refundedMinor: allocation.targetMinor } : {}),
                    // This branch records a refund the provider has already paid back, so what it
                    // records as settled is settled by definition. The marker rides the same
                    // guarded write as the figure, from the values the plan was built from: the
                    // money this write moved, never the target, so a partial after a partial adds
                    // rather than replacing.
                    ...markerWrite.data,
                    updatedAt: new Date(),
                  },
                });
                if ((written?.count ?? 0) === 0) throw allocationConflict;
                // The log entry for the figure this write set, in the same transaction and on the
                // allocation arm only: a write that added nothing set no figure, and an event
                // claiming a commitment there would be the same lie in the other direction. The
                // append is here rather than anywhere else in this function - the order-created
                // event 900 lines above is not an append for this write - because "the function
                // appends something" is exactly the reading that missed this arm.
                if (allocation.addedMinor > 0) {
                  await recordOrderEventOnly(tx, {
                    orderId: allocation.orderId,
                    kind: "refund_committed",
                    actorType: "system",
                    // The ids this allocation placed, so a redelivered event that names the same
                    // refunds is the same fact and a second partial is its own.
                    discriminator: `provider-refund-commit:${claimedIds.slice().sort().join("+") || allocation.addedMinor}`,
                    data: { amountMinor: allocation.addedMinor },
                  });
                }
                // The money this write moved, on the order's own log. The marker above is raised
                // by it and the append above states the raise; until row 3876 nothing stated the
                // movement, so the fold answered `refundedMinor` 0 and `moneyState: refund_pending`
                // on a row whose column read 20000 and whose marker read the same. The buyer's
                // status line folds the log (`refund-status.ts`) while the money line beside it
                // reads the column (`partAlreadyBack`), so one page said the refund was pending and
                // that 200.00 EGP of 500.00 EGP had been refunded in the same breath - and the
                // nightly replay reported the marker as log-silent on every partial provider refund.
                //
                // `raiseRefundedMinorToTotal` appends exactly this event on the full-refund path
                // for the same reason (`order-refund-record.ts`); this arm is the writer it missed.
                // The amount is what the marker gained, not the plan's target: the target is money
                // committed, and on a row that already carried part of it the two differ.
                //
                // `full` is the marker's position after this write, the expression that writer uses
                // and the fact `providerRefundReachedTotalOnTheLog` reads (case-decision.ts). A part
                // refund carries `false` and leaves a case where it is; an order this event took to
                // its own total carries `true` even when the charge as a whole was not refunded.
                const settledMovementMinor = Math.max(
                  0,
                  markerWrite.settledMinor - markerBeforeMinor,
                );
                if (settledMovementMinor > 0) {
                  const totalAfterThisWriteMinor = totalById.get(allocation.orderId) ?? 0;
                  await recordOrderEventOnly(tx, {
                    orderId: allocation.orderId,
                    kind: "refund_settled",
                    actorType: "system",
                    // The ids this allocation placed, so a redelivered event that names the same
                    // refunds is the same fact - the identity the commitment above carries.
                    discriminator: `provider-refund-settle:${claimedIds.slice().sort().join("+") || allocation.addedMinor}`,
                    data: {
                      amountMinor: settledMovementMinor,
                      full: totalAfterThisWriteMinor > 0 && markerWrite.settledMinor >= totalAfterThisWriteMinor,
                      // No case decided this money: a provider refund moved it.
                      caseId: null,
                      refundKey: claimedIds.length === 1 ? claimedIds[0] : null,
                    },
                  });
                }
                // Row 1001's blocker. A settled refund can refund one order of the payment
                // in full while the charge itself is not refunded in full, which lands in
                // this branch - and then the order carries its total with a status that
                // says nothing. netRevenueOf reads exactly that pair as the reservation
                // this writer leaves behind and returns the full total, so the order keeps
                // counting as revenue that came back, and the cancel guard, which refuses
                // when refundStatus is set, stays open on it. The status is written here,
                // under the figure the write above just set, so it can never lower one.
                //
                // The status guard leaves a row a case or a dispute owns alone: their own
                // routes settle it, and the figure above is this writer's existing
                // behaviour for those rows.
                // The status promotion below belongs to an allocation that recorded the figure:
                // it says this order's own total came back through this event. An allocation
                // that adds nothing wrote the marker on a row whose figure is a reservation a
                // case owns, and that row's status is the case's to close.
                const totalMinor = totalById.get(allocation.orderId) ?? 0;
                const refundedInFull =
                  allocation.addedMinor > 0 &&
                  totalMinor > 0 &&
                  allocation.targetMinor >= totalMinor &&
                  allocation.refundIds.length > 0 &&
                  allocation.refundIds.every((id) => settledRefundIds.has(id));
                if (refundedInFull) {
                  // refundRecord is the one writer of a refund's fields, so the status
                  // write carries the same shape every other settle path writes.
                  const promotion = {
                    ...refundRecord(true, totalMajorById.get(allocation.orderId) ?? 0),
                    updatedAt: new Date(),
                  };
                  const promoted = await tx.orders.updateMany({
                    where: {
                      id: allocation.orderId,
                      refundedMinor: allocation.targetMinor,
                      ...notOwnedByAnotherWriter(REFUND_PROMOTION_OWNED_BY_ANOTHER_WRITER),
                    },
                    data: promotion,
                  });
                  // A miss here is the guard working, not a fault: the row's status is
                  // owned by a case decision ("manual_pending") or a dispute, and their own
                  // route is what settles it. Said at debug, because a case-owned row is
                  // not a warning on every provider refund that lands on it.
                  if ((promoted?.count ?? 0) === 0) {
                    logger.debug(
                      `[stripe] charge.refunded ${charge.id}: order ${allocation.orderId} was refunded in full by this event, and its status was left to the case or dispute that owns it.`
                    );
                  }
                }
                // The marker is money actually returned. A larger committed cap is
                // still a reservation, not a reason to debit the difference.
                const ledger = await syncSellerLedgerInTransaction(allocation.orderId, tx, {
                  refundEventId: partialRefundEventId,
                  refundSettledFromMarker: true,
                });
                if (ledger?.dropped) throw new Error(ledger.dropped);
              }
            }, { maxWait: 5000, timeout: 15000 });
            writeConflict = false;
            break;
          } catch (error) {
            // A failed debit is not a stale plan. It must fail the webhook so Stripe can redeliver.
            if (error !== allocationConflict) throw error;
            writeConflict = true;
            if (attempt === 1) break;
          }

          const freshOrders = await prisma.orders.findMany({
            where: { paymentIntentId: intentId, isDeleted: false },
            select: {
              id: true,
              total: true,
              status: true,
              refundStatus: true,
              refundedMinor: true,
              // Kept identical to the first read: the plan is rebuilt from these rows and
              // `asPlanInput` is typed from the first one's shape, so a field on one and not
              // the other does not type-check where the two meet. `orderNumber` is here for
              // that reason as well as for the notice above, which names the order by it.
              orderNumber: true,
              refundSettledMinor: true,
              // The figure it stood at when this row's cap was written, so a reader can tell
              // money that settled since the cap from money that settled before it (row 1300).
              refundSettledBaseMinor: true,
              refundOwedMinor: true,
              userId: true,
              // Same creation order the first read used, so the rebuilt plan splits
              // a truncated pool the same way.
              createdAt: true,
              shop: { select: { sellerId: true } },
            },
          });
          if (!refundsForPlan || freshOrders.length !== refundedOrders.length) break;
          plan = planRefundAllocation(asPlanInput(freshOrders), refundsForPlan);
          for (const [id, totalMinor] of asPlanInput(freshOrders).map((order) => [order.id, order.totalMinor] as const)) {
            totalById.set(id, totalMinor);
          }
          for (const order of freshOrders as any[]) {
            totalMajorById.set(order.id, Number(order.total ?? 0));
            // The rebuilt plan is built from these rows, so the marker and the status the
            // write reads are the ones on them, not the ones from the first read.
            markerById.set(order.id, order.refundSettledMinor ?? null);
            statusById.set(order.id, order.refundStatus ?? null);
          }
        }

        unplacedMinor = plan ? plan.unallocatedMinor : refundedMinor;

        if (writeConflict) {
          // Money this handler could not record because the order moved under it.
          // It is not placed, and the payment is held: a second writer's figure
          // stands and this event's share is for a person to settle.
          logger.warning(
            `[stripe] Charge ${charge.id} (payment ${intentId}): an order changed while the refund was being recorded, so the plan was rebuilt and still did not match. Nothing was lowered, and ${unrecordedMinor} minor units the plan wanted to add were not written. Needs reconciliation.`
          );
        } else if (toWrite.length > 0) {
          // Only the orders whose figure this event moved: a write that recorded the
          // marker alone says nothing new about where the money went.
          placedOn = toWrite
            .filter((entry) => entry.allocation.addedMinor > 0)
            .map((entry) => entry.allocation.orderId);
        }

        // What the orders on this payment record, and what the plan can justify
        // against the charge's own figure. `plan.refundedMinor` is the sum of what
        // the refund list yielded, not what Stripe says moved: on a short or
        // paginated list it looks satisfied while the orders record less than
        // charge.amount_refunded, so the comparison is against the charge.
        const recordedTotal = plan
          ? plan.allocations.reduce((sum, allocation) => sum + allocation.alreadyMinor, 0)
          : 0;
        const placedTotal = plan
          ? plan.allocations.reduce(
              (sum, allocation) => sum + Math.max(allocation.alreadyMinor, allocation.plannedMinor),
              0
            )
          : 0;
        const unaccountedMinor = Math.max(0, refundedMinor - placedTotal);
        // A pool that could not be placed is money nobody can act on - unless the
        // orders already record exactly what the charge says moved AND that record is
        // money that settled, which is a replay of an event that was recorded the first
        // time. A record made of reservations is not that: a decision writes what it is
        // about to pay before anything leaves, so a pool the record only covers in
        // reservations is an unattributed payment that happens to add up, and the case
        // on that order must hold rather than price a hand payout over it.
        // The accumulator is declared because the values are `number | null`: an
        // untyped reduce infers its accumulator from them, and the sum then reads as
        // nullable everywhere below. The null is handled in the body, where it belongs.
        //
        // Each order is read through the same rule its writer uses, not through the raw
        // column: a row written before the column existed carries no marker, and reading
        // it as zero settled says the opposite of what its status says. That row then
        // looked like a reservation covering a pool, and the payment was marked
        // unattributed for a refund the row had already recorded and settled.
        const settledTotal = refundedOrders.reduce<number>(
          (sum, order) =>
            sum +
            settledMinorOf({
              refundSettledMinor: markerById.get(order.id) ?? null,
              refundStatus: statusById.get(order.id) ?? null,
              refundedMinor: order.refundedMinor,
            }),
          0
        );
        // The record covers the charge's money when it holds at least as much as the charge
        // says moved, and that cover is proven only up to what settled. A pool covered
        // entirely by reservations is still an unattributed payment that happens to add up.
        // A record AHEAD of the charge (recordedTotal > refundedMinor) needs no cover from
        // the pool: the charge's money is already inside it, and what makes it explained is
        // that much of it having settled. Requiring the two totals to be equal held a
        // payment for having recorded too much, which is the opposite of a gap.
        const coveredMinor = Math.min(recordedTotal, refundedMinor);
        // Both figures come from a read taken before the writes below, not from a lock: a
        // settlement landing in between can leave a mark on a payment that is settled by the
        // time this runs. Older than this change and unchanged in kind - the mark is a person's
        // signal, not a money write, and it is cleared by hand.
        const recordIsSettled = recordedTotal >= refundedMinor && settledTotal >= coveredMinor;
        const unplacedUnexplained = plan ? plan.unallocatedMinor > 0 && !recordIsSettled : false;
        const markUnattributed = writeConflict || !plan || unaccountedMinor > 0 || unplacedUnexplained;

        if (plan && recordedTotal > refundedMinor) {
          // The orders may record more than the charge says moved, if a decision
          // wrote an amount Stripe has not settled, or if the money came from
          // somewhere this list does not describe. Everything an operator needs to
          // find it: the charge, both totals and the difference as a number, which
          // orders carry the record and what each one carries, and the payment. A
          // warning, so it survives at production level, and no write can lower an
          // order from here.
          const carriers = plan.allocations
            .filter((allocation) => allocation.alreadyMinor > 0)
            .map((allocation) => `${allocation.orderId}=${allocation.alreadyMinor}`)
            .join(", ");
          logger.warning(
            `[stripe] Refund drift on charge ${charge.id} (payment ${intentId}): Stripe reports amount_refunded ${refundedMinor}, the orders record ${recordedTotal}, a difference of ${recordedTotal - refundedMinor} minor units. Orders: ${plan.allocations.map((allocation) => allocation.orderId).join(", ") || "none"}. Recorded on: ${carriers || "no order"}. Nothing was lowered; check the difference in Stripe.`
          );
        }

        if (markUnattributed) {
          // The money moved and no order says so: the list could not be read, no
          // order had room for any of it, or the orders record less than the
          // charge says moved and the plan cannot close the gap. A case on these
          // orders must not decide a refund of its own until a person has looked.
          const driftReason = writeConflict
            ? "write_conflict"
            : !plan
              ? "no_plan"
              : unaccountedMinor > 0
                ? "unaccounted"
                : "unplaced_unexplained";
          // The fact is about the payment, so it is stamped on the payment. The orders on it are
          // stamped too, from this same decision, because the readers that ask "does this order's
          // payment have a drift" have not all moved to the payment row yet; while both exist they
          // cannot disagree, because one decision writes both. The order column loses its writer
          // once every reader reads the row.
          // One transaction, because the two statements are one fact: a drift on the payment with no
          // stamp on any order is exactly the state a column-only reader goes blind on, and two
          // statements can leave it. The fan-out ends in step 2; until then this makes the pair
          // atomic rather than merely adjacent.
          // The refunds this row is the sum of, named by the provider rather than left as a figure.
          // The money could not be placed on an order, so nothing downstream holds the refund's id:
          // the order rows keep what they were told, and a person clearing the drift had only the
          // amount to record. The ids come from the list read above, and only when that list was read
          // - an unreadable list is not evidence that no refund moved, so it must not replace ids a
          // previous event recorded with nothing.
          const movedRefundIdsForDrift =
            rawRefundsForPlan === null ? null : [...settledRefundIds];
          // Filled inside the transaction and read after it commits: the appends below must not be
          // able to take the mark down with them.
          let markedOrderIds: string[] = [];
          // The same for the mark's own instant: it is taken inside the callback beside the column
          // write so the column and the event keys cannot disagree about when the mark happened, and
          // it is carried out on this binding because the appends run after the commit, outside the
          // callback's scope. A `const` inside the callback is invisible to them.
          let markInstant: Date = new Date();
          await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
          await tx.payment_drifts.upsert({
            where: { paymentIntentId: intentId },
            create: {
              paymentIntentId: intentId,
              reason: driftReason,
              providerMinor: refundedMinor,
              recordedMinor: recordedTotal,
              // Given explicitly rather than left to the client: a create that omits the field writes an
              // empty list anyway (measured), so this only makes the value visible in the write. An empty
              // list here claims nothing - see the column's own note for why absent and empty read the
              // same and where the distinction actually lives.
              refundIds: movedRefundIdsForDrift ?? [],
              stampedAt: new Date(),
            },
            // A second event for the same payment restates the same fact: refresh the figures and
            // clear any earlier clearance, because a person clearing a drift cannot have been
            // answering a drift that had not happened yet. The ids are restated with the figures for
            // the same reason, and they are SET rather than pushed: this row is the payment's current
            // state, and an id kept here after the provider stopped naming it would be an identity for
            // money that is no longer in the sum above it.
            update: {
              reason: driftReason,
              providerMinor: refundedMinor,
              recordedMinor: recordedTotal,
              ...(movedRefundIdsForDrift ? { refundIds: { set: movedRefundIdsForDrift } } : {}),
              stampedAt: new Date(),
              clearedAt: null,
              clearedBy: null,
            },
          });
          // The orders this mark lands on, read before the write and with the write's own `where`
          // left exactly as it was. Reading first is what lets each marked order carry an event of
          // its own - the log is keyed per order and this write is per payment. Leaving the `where`
          // alone is deliberate: narrowing the update to these ids would let an order created in the
          // gap between this read and that write escape the hold, and a missing hold on a refund
          // nobody can attribute is a payout hole, while a mark with no event is a log that catches
          // up. The trade is made in that direction on purpose, and `refundUnattributedOf` is where
          // the reader is told the column wins it.
          // In its own try/catch: a read that throws would roll this transaction back and the mark
          // would never land, which is the failure the after-commit append exists to avoid. A read
          // that fails costs the log, not the hold.
          try {
            markedOrderIds = (
              await tx.orders.findMany({
                where: { paymentIntentId: intentId, isDeleted: false },
                select: { id: true },
              })
            ).map((row: { id: string }) => row.id);
          } catch (readError) {
            markedOrderIds = [];
            logger.error(
              `[stripe] Charge ${charge.id} (payment ${intentId}): the orders to be marked unattributed could not be read, so this mark lands with no event of its own. The column still holds them. ${
                readError instanceof Error ? readError.message : String(readError)
              }`
            );
          }
          markInstant = new Date();
          const marked = await tx.orders.updateMany({
            where: { paymentIntentId: intentId, isDeleted: false },
            data: { refundUnattributedAt: markInstant, updatedAt: markInstant },
          });
          // The count is the only thing that says the mark exists, and it is what
          // the sentence below claims and what holds a case on these orders, so the
          // flag follows the write rather than the decision to write. The
          // `isDeleted: false` above is an unreachable guard today: the only writer
          // that soft-deletes an order requires its payment reference to be gone
          // first, so nothing on a payment can be deleted in this gap. It stays to
          // protect a writer that does not exist yet, not a race that does. The miss
          // the count exists for is the absent arm - no live order on the payment.
          markedUnattributed = marked.count > 0;
          });
          if (!markedUnattributed) {
            logger.error(
              `[stripe] Charge ${charge.id} (payment ${intentId}): the refund money could not be placed on any order and the orders could not be marked unattributed either - no live order matches this payment now. Nothing holds a case on it and ${unplacedMinor} minor units are unaccounted for. Needs reconciliation.`
            );
          }
          // The mark's own events, appended after the transaction commits and one order at a time.
          // Both of those are the point. After the commit, because an append that threw inside the
          // transaction would roll the mark back with it, and a lost hold on a refund nobody can
          // attribute is the hole the mark exists to close; one at a time, because one order's
          // failed append must not keep the others' events out of the log. What is left is the state
          // this row already lives with - the column set, the log short of it - and the merge rule
          // answers it for the reader: the column wins, so these rows still hold.
          for (const markedOrderId of markedOrderIds) {
            try {
              await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
                await recordOrderEventOnly(tx, {
                  orderId: markedOrderId,
                  kind: "refund_unattributed",
                  actorType: "system",
                  // The payment and the order together: a redelivered drift for the same order finds
                  // its row and appends nothing, and two orders on one payment get one event each.
                  // The instant is part of the key, not only the payment and the order: a second
                  // unattributable refund on the same intent after a person cleared the first is a
                  // second fact, and a key naming only the pair would append nothing - leaving the
                  // log's newest word `refund_attributed` while the column says marked.
                  discriminator: `unattributed:${intentId}:${markedOrderId}:${markInstant.toISOString()}`,
                  // The mark's own instant, not the append clock: without it the stored event
                  // answers `new Date()` at append time, after the commit, and the fold's field is
                  // documented as the mark event's own timestamp - so the column and the log would
                  // disagree about when the mark happened while the key agreed about which mark.
                  at: markInstant,
                  data: null,
                });
              });
            } catch (error) {
              // Recorded rather than swallowed, and not rethrown: the mark is already committed and
              // holds. Rethrowing would turn a log failure into a lost hold on money, which is the
              // worse of the two, so the failure goes to the log the operator reads.
              logger.error(
                `[stripe] Charge ${charge.id} (payment ${intentId}): order ${markedOrderId} carries the unattributed mark but its refund_unattributed event could not be appended - the column holds and the order log is short of it. ${
                  error instanceof Error ? error.message : String(error)
                }`
              );
            }
          }
        } else if (!writeConflict && addedNoFigure && plan) {
          // The plan placed the money and every order already records it: a
          // replayed event, or a refund this platform issued, whose amount was
          // written before the webhook arrived. Nothing to write, and nothing to
          // hold: marking these orders unattributed would put every case on them
          // on hold over money that is already on the books. A marker written on
          // its own is the same situation to a reader - the money was already on
          // the record - so it does not turn this into news either.
          planAddedNothing = true;
          placedOn = plan.allocations
            .filter((allocation) => allocation.plannedMinor > 0)
            .map((allocation) => allocation.orderId);
        }

        // The list and the charge's own total have to agree. When they do not,
        // the plan was built from less than Stripe says moved - a page that did
        // not arrive, a refund object the expand skipped - and the difference is
        // money nothing has accounted for. Say so with both numbers rather than
        // letting the allocation look complete.
        if (plan && plan.refundedMinor < refundedMinor) {
          logger.warning(
            `[stripe] Charge ${charge.id} (payment ${intentId}) reports ${refundedMinor} minor units refunded but its refund list only accounts for ${plan.refundedMinor}: ${refundedMinor - plan.refundedMinor} is unaccounted for. Needs reconciliation.`
          );
        } else if (plan && plan.refundedMinor > refundedMinor) {
          // The other direction: the list accounts for more than the charge's own
          // figure. The refund objects are the record of money that moved, so the
          // write follows the list and the charge's figure is the one that is
          // behind - a refund that landed between the event and the list read
          // looks exactly like this, and the next event carries the higher figure.
          // Said plainly so a reader can tell that benign race from a real
          // discrepancy.
          logger.warning(
            `[stripe] Charge ${charge.id} (payment ${intentId}) reports ${refundedMinor} minor units refunded but its refund list accounts for ${plan.refundedMinor}, ${plan.refundedMinor - refundedMinor} more. The refund objects are the record of money that moved, so the write follows the list and the charge's figure is the one that is behind: a refund that landed while the list was being read looks like this, and the next event carries the higher figure. If no later event moves it, check the difference in Stripe.`
          );
        }

        // Three different situations, and the log has to name the one that fired,
        // because each sends a person somewhere else. When the orders already
        // record more than the charge says moved, the pool was not placed because
        // there was nothing honest to add it to, and the record is ahead, not
        // short. When the refund list could not be read, the money moved and
        // nothing says where. When the list was read and the money still had
        // nowhere to go, the orders that could have taken it are not in the
        // record this run reads - a soft-deleted order's money is not counted, so
        // the pool outgrows the room - and that is a different fault from a list
        // that failed to load.
        recordAhead = recordedTotal > refundedMinor;
        if (unplacedMinor > 0 && recordAhead) {
          logger.warning(
            `[stripe] Refund allocation on charge ${charge.id} (payment ${intentId}): the orders already record ${recordedTotal} against a charge that says ${refundedMinor} moved, so ${unplacedMinor} minor units were not added. The record is ahead of the charge, not short; check the difference in Stripe.`
          );
        } else if (unplacedMinor > 0 && !plan) {
          logger.warning(
            `[stripe] Charge ${charge.id} (payment ${intentId}) reports ${refundedMinor} minor units refunded but its refund list could not be read, so ${unplacedMinor} could not be placed on any order. Needs reconciliation.`
          );
        } else if (unplacedMinor > 0) {
          logger.warning(
            `[stripe] Refund allocation on charge ${charge.id} (payment ${intentId}): the refund list was read and accounts for ${plan?.refundedMinor ?? 0} minor units, but ${unplacedMinor} of it could not be placed on any live order and the orders do not already record it. Needs reconciliation.`
          );
        }
      }

      const amount = (refundedMinor / 100).toFixed(2);
      const expected = (intentTotalMinor / 100).toFixed(2);
      const headline = settledInFull
        ? "Refund recorded"
        : fullyRefunded
          ? "Refund not settled yet"
          : "Partial refund on a payment";
      // "Could not be placed on any order" is only the truth when the money is
      // missing. When the orders already record more than the charge shows, the
      // money was not added because there was nothing honest to add it to, and
      // saying it went nowhere would send a seller looking for money that is not
      // lost. Two sentences, because they mean two different things.
      // One sentence, for the one situation that reaches here with money left over:
      // the orders record more refunded than the charge says moved. A person has to
      // look at that, and it is not "money could not be placed" - nothing is
      // missing from the record. A list that could not be read has its own sentence
      // below.
      const unplacedSentence = recordAhead
        ? ` The orders on this payment record more refunded than Stripe says moved, so the ${(unplacedMinor / 100).toFixed(2)} was not added and someone needs to check the difference in Stripe.`
        : "";
      // A refund that lands on an order a case decided does not finish that case:
      // it stays "manual_pending" until a person settles it through the case route,
      // which is the only route that can. A notice that says only "marked refunded
      // and blocked from shipping" reads as finished, and the person who reads it
      // has no reason to go looking for the case still open behind it.
      let casesStillOpen = 0;
      if (settledInFull) {
        try {
          // Both id types: a case whose `orderId` holds a plain string is a case still waiting,
          // and the typed read answered it as absent - so the notice said the refund finished
          // while the case behind it still needed a person. The predicate is this reader's own
          // (a decided case still pending a manual refund), which is why it stays here.
          const waiting = (
            await readOrderCasesForOrders(
              prisma,
              refundedOrders.map((order: any) => String(order.id)),
              { orderId: 1 },
            )
          ).filter((row: any) => stateOf(row.refundStatus) === "manual_pending" && row.status === "decided");
          casesStillOpen = new Set(waiting.map((row: any) => String(row.orderId))).size;
        } catch (readError: any) {
          // The refund record is worth more than the sentence describing it: a read
          // that fails here must not stop the orders being marked.
          logger.warning(
            `[stripe] could not read the cases waiting on a settle for payment ${intentId}: ${readError?.message}`
          );
        }
      }

      // Admin only: a seller cannot settle a case, so telling them one is open
      // hands them a task they cannot do. A seller still gets the refund record
      // itself, because a refund on their order is theirs to know about.
      const caseSentence = casesStillOpen
        ? ` ${casesStillOpen} case(s) on these orders are still open: a hand refund was decided and the provider paid it first, so a person has to open the case and settle it to close it.`
        : "";

      const detail = settledInFull
        ? `Stripe refunded ${amount} ${String(charge.currency ?? "").toUpperCase()} on payment ${intentId}. ${changed.count} order(s) are marked refunded and blocked from shipping.`
        : fullyRefunded && failedStatuses.length > 0
          ? // A refund that did not go through is not waiting on anything, but it is not
            // finished either: the sweep re-issues a cancelled order's refund under a repair
            // key and hands the payment over after a day if that keeps failing, while a
            // refund on an order that was not cancelled has nothing behind it. Said as what
            // happens rather than as advice for a state this handler cannot see.
            `Stripe reports ${amount} ${String(charge.currency ?? "").toUpperCase()} refunded in full on payment ${intentId}, but a refund on it did not go through at the provider (${failedStatuses.join(", ")}), so the money has not reached the buyer. ${confirmedByAPerson > 0 ? `${confirmedByAPerson} order(s) are in the refund queue for a person. ` : ""}No order is marked refunded, and all of them are blocked from shipping. The refund sweep retries a cancelled order's refund and hands the payment to a person after a day if it keeps failing; a refund on an order that was not cancelled has nothing retrying it.`
          : fullyRefunded
          ? `Stripe reports ${amount} ${String(charge.currency ?? "").toUpperCase()} refunded in full on payment ${intentId}, but ${refundsNow === null ? "its refund list could not be read" : `the refund is still ${unsettledStatuses.join(", ")}`}. ${settledByTheJob > 0 ? `${settledByTheJob} cancelled order(s) are waiting on the reconciliation job, which keeps checking until the provider settles it. ` : ""}${confirmedByAPerson > 0 ? `${confirmedByAPerson} order(s) are in the refund queue for a person to confirm at the provider. ` : ""}No order is marked refunded, and all of them are blocked from shipping.`
          : placedOn.length > 0
          ? `Stripe refunded ${amount} of the ${expected} this payment was worth (payment ${intentId}), and it is recorded across order ${placedOn.join(", ")}, in proportion to what each order was worth. That is less than the payment's total, so no order is marked refunded and a case can still refund what is left.${unplacedSentence}${markedUnattributed ? " The payment is marked unattributed, so a case on it is on hold until someone clears the mark." : ""}`
          : recordAhead
            ? `Stripe refunded ${amount} of the ${expected} this payment was worth (payment ${intentId}). The orders on it already record more than that, so nothing new was recorded and every case on them is on hold until someone checks the difference in Stripe.`
            : markedUnattributed
              ? `Stripe refunded ${amount} of the ${expected} this payment was worth (payment ${intentId}). Nothing says which order it belonged to, so the orders are marked and every case on them is on hold; settle it in Stripe and clear the mark from the case.`
              : `Stripe refunded ${amount} of the ${expected} this payment was worth (payment ${intentId}). Nothing says which order it belonged to, and the orders could not be marked either, so nothing holds a case on this payment: settle it in Stripe and check these orders by hand.`;

      logger.warning(`[stripe] ${headline}: ${detail}`);

      // A second event id on a charge that is already recorded changes nothing,
      // and a notice reading "0 order(s) are marked refunded" is worse than
      // silence: it looks like a refund nobody acted on. A partial refund still
      // needs a person, so that one is always told.
      // A full refund that changed nothing and a partial refund whose money is
      // already recorded are the same thing to a reader: there is nothing to tell
      // them that they do not already know.
      const nothingNew = !fullyRefunded && planAddedNothing && unplacedMinor === 0;
      const alreadyRecorded = (fullyRefunded && changed.count === 0) || nothingNew;
      if (!alreadyRecorded) try {
        const sellerIds = [
          ...new Set(refundedOrders.map((order: any) => order.shop?.sellerId).filter(Boolean)),
        ] as string[];
        const adminUser = await adminRecipient(logger);
        const receivers = [...sellerIds, ...(adminUser ? [adminUser.id] : [])];
        for (const receiverId of receivers) {
          await prisma.notifications.create({
            data: {
              title: headline,
              // The open-case sentence is for the admin: a seller cannot settle a
              // case, and handing them a task they cannot do is the same defect as
              // a notice that reads as finished. The seller still gets the refund
              // record itself, because a refund on their order is theirs to know.
              message: receiverId === adminUser?.id ? `${detail}${caseSentence}` : detail,
              creatorId: adminUser?.id ?? receiverId,
              receiverId,
              redirect_link: `/dashboard/orders`,
            },
          });
        }

        // The buyer's money went back and they were the last to know: the order
        // still reads Paid, so the only trace was a seller's dashboard. A
        // refunded order is not a cancelled one, and the buyer's page now shows
        // the refund line on it too.
        if (changed.count > 0 && settledInFull) {
          // One notice per order, to the buyer of that order, carrying that order's
          // own figure. The charge's amount is the sum across every order on the
          // payment: naming one order with it told that buyer they were refunded
          // money that went back for somebody else's order.
          for (const refundedOrder of refundedOrders) {
            const buyerId = (refundedOrder as any).userId as string | null | undefined;
            if (!buyerId) continue;
            const orderAmount = (orderTotalMinor(refundedOrder.total) / 100).toFixed(2);
            await prisma.notifications.create({
              data: {
                title: "Your payment was refunded",
                message: `We refunded ${orderAmount} ${String(charge.currency ?? "").toUpperCase()} for order ${orderReferenceOf(refundedOrder)}. It can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`,
                creatorId: buyerId,
                receiverId: buyerId,
                redirect_link: `/order/${refundedOrder.id}`,
              },
            });
          }
        }
      } catch (notifyError) {
        logger.error(
          `Could not notify about a refund on payment ${intentId}: ${(notifyError as Error)?.message}`
        );
      }

      await redis.set(`stripe-event:${event.id}`, "processed", "EX", 86400);
      return res.status(200).json({ received: true });
    }

    // A canceled intent is final: Stripe will never take that payment, so the
    // orders waiting on it are dead and the stock they hold belongs back in the
    // shop now rather than whenever the lifecycle sweep next runs. Only orders
    // still waiting for payment are closed: one the sweep already abandoned, or
    // one paid by another intent, is not this event's to touch. The status
    // write is conditional, so a repeated delivery closes nothing twice and
    // releases nothing twice.
    if (String(event.type) === "payment_intent.canceled") {
      const intent = event.data.object as Stripe.PaymentIntent;
      const sessionId = intent.metadata?.sessionId ?? null;
      const reason = String((intent as any).cancellation_reason ?? "no reason given");

      // Only the intent the checkout session would charge right now. A session
      // can hold a replacement - when its intent can no longer be paid,
      // create-payment-intent mints a new one keyed on the intent it replaces -
      // and an event for a superseded intent must not close orders the live one
      // is about to pay for. The session is what says which intent is current:
      // the orders keep the original intent stamped until the succeeded handler
      // writes the paying one, so the stamp cannot answer it.
      // A read that failed is not the same answer as a session that is gone:
      // the first says nothing about which intent is current, the second says
      // this one is not. Folded together, a transient Redis error was acked as
      // "the session is no longer stored": the event was marked processed,
      // Stripe stopped retrying, and the session's orders stayed open holding
      // their stock until the lifecycle sweep found them hours later.
      let sessionIntentId: string | null = null;
      let sessionKnown = false;
      let sessionUnreadable = false;
      if (sessionId) {
        try {
          const raw = await redis.get(`payment-session:${sessionId}`);
          if (raw) {
            sessionKnown = true;
            sessionIntentId = JSON.parse(raw)?.paymentIntentId ?? null;
          }
        } catch (readError) {
          sessionUnreadable = true;
          logger.error(
            `[stripe] Could not read session ${sessionId} to check whether payment ${intent.id} is the current one: ${(readError as Error)?.message}. The event is not acknowledged, so Stripe redelivers it.`
          );
        }
      }

      if (sessionUnreadable) {
        // Hand the claim back before answering, so Stripe's retry is handled
        // instead of being answered as a duplicate inside the minute the claim
        // would otherwise hold. Nothing is closed and nothing is marked: the
        // orders stay exactly where they are until the session can be read.
        await redis.del(eventKey);
        ownedEventClaim = null;
        return res.status(500).json({ received: false });
      }

      if (!sessionKnown || sessionIntentId !== intent.id) {
        // Either the session is gone - the sweep abandons those orders when
        // their window runs out, so nothing is stranded - or this intent was
        // replaced by one that can still be paid. Neither is this event's to
        // close.
        logger.warning(
          `[stripe] payment_intent.canceled on payment ${intent.id} (${reason}); session ${sessionId ?? "none"} is ${
            sessionKnown ? `on payment ${sessionIntentId ?? "none"}` : "no longer stored"
          }, so this intent is not the one that would charge it. No order was closed.`
        );
        await redis.set(`stripe-event:${event.id}`, "processed", "EX", 86400);
        return res.status(200).json({ received: true });
      }

      const pendingOrders = sessionId
        ? await prisma.orders.findMany({
            where: { sessionId, status: "pending_payment", isDeleted: false },
            // The three fields the shared arms read. A close that asks only for the id
            // and the status cancels a row whose money was already decided, and this is
            // an event door: nothing a person typed asks it to.
            select: {
              id: true,
              items: true,
              deliveryStatus: true,
              refundStatus: true,
              chargebackLostAt: true,
              chargebackLostMinor: true,
            },
          })
        : [];

      const closedIds: string[] = [];
      for (const order of pendingOrders) {
        const closed = await withOrderEvent(
          prisma,
          {
            orderId: order.id,
            kind: "order_closed",
            actorType: "provider",
            discriminator: `stripe:${event.id}:intent-canceled`,
            data: { reason: intent.cancellation_reason ?? null, cause: "intent_cancelled" },
          },
          {
            where: {
              id: order.id,
              status: "pending_payment",
              AND: cancelSafetyArms(order),
            },
            data: { status: "Cancelled" },
          },
        );
        if (closed.count === 1) closedIds.push(order.id);
      }

      // The stock comes back for the session's dead orders, whether or not each one could be
      // closed. The close is refused when the row carries a refund decision (`cancelSafetyArms`),
      // and that refusal is about the status write - the hold is not the status's to keep. Tying the
      // release to `closedIds` left a pending_payment row that carries a refundStatus open *and*
      // holding its units: nothing else releases them, because the abandonment sweep only closes
      // orders still waiting for payment and this handler was the one place the hold could come back
      // from. A seller's units then disappear with nothing saying why (row 1461).
      //
      // Safe to do for every pending order here because the session is dead: the guard above has
      // established that this intent is the one the session would charge, and a canceled intent is
      // final. The release is session-scoped and idempotent (`releaseReservation`), so the sweep's
      // later release of the same session finds nothing left to give back.
      let releaseOutcome: { released: number; stuck: number } | null = null;
      if (pendingOrders.length > 0) {
        const items = pendingOrders.flatMap((order) => order.items ?? []);
        try {
          releaseOutcome = await releaseReservation({
            sessionId,
            items,
            reason: `payment intent canceled, session ${sessionId}`,
          });
        } catch (releaseError) {
          logger.error(
            `[stripe] Canceled intent ${intent.id}: closed order(s) ${closedIds.join(",")} of session ${sessionId ?? "none"} but could not release their stock reservation: ${releaseError}`
          );
        }
      }

      logger.warning(
        // What the release answered, not how many orders were asked about: `released` counts the rows
        // whose hold came back and `stuck` the ones whose counter could not cover them, so a line
        // reporting the order count would call a stuck release a success.
        `[stripe] payment_intent.canceled on payment ${intent.id} (${reason}); session ${sessionId ?? "none"}: closed ${closedIds.length} of ${pendingOrders.length} order(s), the release answered ${releaseOutcome?.released ?? 0} released and ${releaseOutcome?.stuck ?? 0} stuck.`
      );

      await redis.set(`stripe-event:${event.id}`, "processed", "EX", 86400);
      return res.status(200).json({ received: true });
    }

    // A declined attempt is not the end of the checkout: the same intent can be
    // paid on a retry, so nothing is cancelled and no stock is released here.
    // What was missing was a record - the event used to be acknowledged and
    // dropped - so the reason and a count of failed attempts are written onto
    // the orders the checkout owns. If the buyer never retries, the lifecycle
    // sweep closes the order when its hold runs out, and that path releases the
    // stock. Deliberate: the sweep asks Stripe whether the intent is still live
    // before it closes anything, a check this handler cannot make safely from
    // one event.
    if (String(event.type) === "payment_intent.payment_failed") {
      const intent = event.data.object as Stripe.PaymentIntent;
      const sessionId = intent.metadata?.sessionId ?? null;
      const decline = (intent as any).last_payment_error;
      const reason = decline
        ? `${decline.code ?? decline.type ?? "declined"}${decline.message ? `: ${decline.message}` : ""}`
        : "no reason given";

      const recorded = sessionId
        ? await prisma.orders.updateMany({
            where: { sessionId, status: "pending_payment", isDeleted: false },
            data: {
              lastPaymentError: reason.slice(0, 500),
              paymentFailureCount: { increment: 1 },
            },
          })
        : { count: 0 };

      logger.warning(
        `[stripe] payment_intent.payment_failed on payment ${intent.id} (${reason}); recorded on ${recorded.count} order(s) of session ${sessionId ?? "none"} still waiting for payment.`
      );

      await redis.set(`stripe-event:${event.id}`, "processed", "EX", 86400);
      return res.status(200).json({ received: true });
    }

    // Money that never reached the seller was invisible: transfer and payout
    // events were acked and dropped. We keep no ledger (that is a separate
    // product decision), so the honest record is a notification the people who
    // can act on it will see.
    //
    // account.updated used to be handled here too, warning the seller and an
    // admin that a restricted Stripe account stopped card orders. The platform
    // collects every card payment now, so nothing in the payment path consults
    // the seller's account and the warning named a failure that can no longer
    // happen. It is answered
    // above rather than here: see the explicit return, which keeps a routine
    // high-volume event out of the "no handler" line at the tail.
    // Stripe's own type union does not list every event this account can
    // receive, so the name is compared as a plain string.
    const eventType = String(event.type);
    // Deliberately ignored, and said out loud rather than left to the tail: the
    // seller's Connect flags gate nothing any more, so a restricted account is
    // not a fault anyone acts on. Stripe sends this event for every profile
    // tweak, and a routine event falling through to the tail would dilute the
    // line that exists to make a new kind of failure noticeable.
    if (eventType === "account.updated") {
      await redis.set(`stripe-event:${event.id}`, "processed", "EX", 86400);
      return res.status(200).json({ received: true });
    }

    if (eventType === "transfer.failed" || eventType === "payout.failed") {
      const failed = event.data.object as any;
      const amount = Number(failed.amount ?? 0) / 100;
      const currency = String(failed.currency ?? "").toUpperCase();
      const destination =
        typeof failed.destination === "string" ? failed.destination : failed.destination?.id;
      logger.error(
        `${eventType} ${failed.id}: ${amount.toFixed(2)} ${currency} did not reach ${destination ?? "its destination"}. ${failed.failure_message ?? failed.failure_code ?? ""}`
      );
      try {
        const adminUser = await adminRecipient(logger);
        if (adminUser) {
          await prisma.notifications.create({
            data: {
              title: eventType === "payout.failed" ? "Seller payout failed" : "Seller transfer failed",
              message: `${amount.toFixed(2)} ${currency} did not reach the seller's account (${destination ?? "unknown destination"}). ${failed.failure_message ?? failed.failure_code ?? "No reason given by Stripe."} Pay the seller by hand and check their Stripe account.`,
              creatorId: adminUser.id,
              receiverId: adminUser.id,
              redirect_link: `/dashboard/payments`,
            },
          });
        }
      } catch (notifyError) {
        logger.error(
          `Could not flag ${eventType} ${failed.id}: ${(notifyError as Error)?.message}`
        );
      }
      await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
      return res.status(200).json({ received: true });
    }

    // A refund the provider created as succeeded can fail minutes later: every refund this
    // platform issues is a card refund, and a card refund starts as succeeded and can move to
    // failed or canceled afterwards. Nothing in this tree consumed refund.failed or
    // refund.updated, so the order's settled marker kept counting money that never arrived,
    // and every reader that prices money-that-moved off it was wrong for that order - the hand
    // payout's own price (caseHandRefundPrice) and the seller's revenue among them.
    //
    // This arm takes that refund's money back off the marker and touches nothing else. The
    // order's status is deliberately left alone: "refunded" is the decision a person or a case
    // recorded, the marker is the column that says how much of it really moved, and moving the
    // status here would tell the buyer a person is now paying them by hand - a different
    // change, with its own copy, its own queue and its own notifications.
    //
    // A payload whose status is succeeded writes nothing here, and that is not a gap: the money
    // of a refund that settles already has an owner - charge.refunded allocates it, per order,
    // from the charge's own refund list, and the reconciliation sweep records it from the
    // provider's answer. Raising from this payload would be a third, cruder allocation: its
    // amount is the refund's, which on a session refund covering several orders is not one
    // order's share, and on a partial refund is not the order's total.
    if (eventType === "refund.failed" || eventType === "refund.updated") {
      const refund = event.data.object as any;
      const refundId = String(refund?.id ?? "");
      // The payload's status decides, not the event's name: refund.updated carries a success
      // as often as a failure, and a failure can arrive under either name.
      const refundStatus = String(refund?.status ?? "");
      const failed = refundStatus === "failed" || refundStatus === "canceled";
      // The order the refund was issued for, stamped into the refund's metadata by
      // processRefund. A refund with no order on it names no row to touch, and a session
      // refund stamps a session key rather than an order id, which matches no row either -
      // so it is where the search starts, not the population.
      const refundOrderId =
        typeof refund?.metadata?.orderId === "string" ? refund.metadata.orderId : "";
      if (failed && refundId) {
        const amountMinor = Math.max(0, Math.round(Number(refund?.amount ?? 0)));
        // The payment, from the failure's own refund object, read once: the release checks an id-less
        // movement against it (the amount alone cannot separate two refunds of one figure) and the
        // collision log below names it so a person knows which payment to look at.
        const refundPaymentIntentId =
          typeof refund?.payment_intent === "string"
            ? refund.payment_intent
            : typeof (refund?.payment_intent as any)?.id === "string"
              ? (refund.payment_intent as any).id
              : null;
        // Row todo-01MA25Y7EWQEKJPA4XJ512K0MA: one provider refund can cover several orders - a
        // session refund is the ordinary case - and processRefund stamps ONE order id into the
        // metadata. Lowering only that order left every sibling counting the money as settled with
        // nothing that ever corrects it: their markers stayed high, a later hand payout on those
        // orders priced as covered, and the buyer never got that share. Silent, on a row where every
        // screen agreed with itself.
        //
        // So the refund's own id comes first and it is the population, not a hint: every order whose
        // entries name it is lowered by its own entry's amount, and the tombstone rides the same
        // update, so a redelivery of this failure finds the id tombstoned and does nothing.
        // The id alone, and deliberately not narrowed by the payment: `orders.paymentIntentId` is
        // nullable, and the order this row exists to find is the one whose own column is blank while
        // its entries name the refund. Narrowing by the column would drop exactly the silent sibling
        // and keep the easy case. The payment narrows a movement, not an order.
        const namedOrders = await prisma.orders.findMany({
          where: { refundSettledIds: { has: refundId } },
          select: { id: true },
          orderBy: { id: "asc" },
        });
        const orderIds = namedOrders.map((row) => row.id);
        // The named order runs last when the id arm already covered it, and on its own when the
        // refund's metadata is the only thing that names it: that is the arm this handler had
        // before, matching an id-less entry by payment and amount.
        if (refundOrderId && !orderIds.includes(refundOrderId)) orderIds.push(refundOrderId);
        type Lowered = Awaited<ReturnType<typeof lowerSettledMarkerForFailedRefund>>;
        let released = 0;
        let unidentified = 0;
        for (const orderId of orderIds) {
          // A sibling whose row names the refund on its id list but records no entry for it cannot
          // have its share priced: the only figure left is the refund's own, and on a refund that
          // spans orders that is nobody's share. Before the population widened this shape was
          // harmless - the only order it could reach was the one the event named. So it is read
          // first and paged rather than lowered, and the row is left exactly as it was.
          if (orderId !== refundOrderId) {
            const sibling = await prisma.orders.findFirst({
              where: { id: orderId, refundSettledIds: { has: refundId } },
              select: { refundSettledMovements: true },
            });
            const entries: any[] = Array.isArray((sibling as any)?.refundSettledMovements)
              ? (sibling as any).refundSettledMovements
              : [];
            const namesIt = entries.some(
              (entry: any) => typeof entry?.refundId === "string" && entry.refundId === refundId,
            );
            if (!namesIt) {
              unidentified += 1;
              logger.warning(
                `Stripe refund ${refundId} on payment ${refundPaymentIntentId ?? "unknown"} is ${refundStatus} at ${amountMinor} minor units, and order ${orderId} names it without recording what it counted for it. Nothing was released: a person has to price that order's share.`,
              );
              continue;
            }
          }
          let outcome: Lowered | null = null;
          // Two attempts, and only for a lost claim: a conflict is another writer landing on the
          // same row at the same moment, and the second read sees what the winner committed.
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            outcome = await prisma.$transaction((tx: Prisma.TransactionClient) =>
              lowerSettledMarkerForFailedRefund({
                tx,
                orderId,
                refundId,
                amountMinor,
                paymentIntentId: refundPaymentIntentId,
              }),
            );
            if (outcome.ok || outcome.reason !== "conflict") break;
          }
          if (outcome?.ok) {
            released += 1;
            // Both figures: what came off and what the order records now. The delta is the one a
            // person checking a release needs - a line that printed only the result could not show an
            // over- or under-release to anyone who did not already know the prior marker.
            logger.warning(
              `Stripe refund ${refundId} is ${refundStatus} after it was counted as settled: order ${orderId} no longer counts ${outcome.releasedMinor} minor units as settled and now records ${outcome.settledMinor}.`,
            );
          } else if (outcome?.reason === "unidentified_movement") {
            // The money is counted and cannot be proven to be this refund's, so nobody's code takes
            // it off: a person does, and this line is what tells them which entries stand.
            unidentified += 1;
            logger.warning(
              `Stripe refund ${refundId} on payment ${refundPaymentIntentId ?? "unknown"} is ${refundStatus} at ${amountMinor} minor units, and order ${orderId} holds ${outcome.candidates.length} settled movement(s) of that amount with no refund id (landed ${outcome.candidates
                .map((candidate) => candidate.landedMinor)
                .join(", ")}). Nothing was released: a person has to decide which entry this refund was.`,
            );
          } else if (outcome?.reason === "nothing_to_release") {
            // Three truths, none of them an error: the refund never raised this order's marker,
            // it was already lowered, or the row predates the id lists and cannot say what it
            // counted. Said at info, because a redelivery of a failure lands here by design.
            logger.info(
              `Stripe refund ${refundId} is ${refundStatus} and order ${orderId} records no settled money for it; nothing was lowered.`,
            );
          } else {
            // A claim that could not be won in two attempts is not an answer about this refund.
            // Throwing hands the event back to Stripe, whose retry is safe: the lower is a claim
            // on the refund's own id, so a retry of a lowering that did land finds nothing.
            throw new Error(
              `Could not lower the settled marker of order ${orderId} for refund ${refundId}: another write kept winning the row.`,
            );
          }
        }
        // The page, and only where neither arm could reach the money: no order's entries name this
        // refund and no order has tombstoned it, so the figure is counted somewhere the id cannot
        // reach - an id-less writer, a drift entry, a movement recorded from a figure. An amount is
        // genuinely unapportionable there, which is why this is a line for a person rather than a
        // guess: it carries the payment, the refund and the amount. The tombstone is read rather
        // than assumed, so a redelivery of a failure already handled here stays quiet.
        if (released === 0 && unidentified === 0 && namedOrders.length === 0) {
          const tombstoned = await prisma.orders.count({
            where: { refundFailedIds: { has: refundId } },
          });
          if (tombstoned === 0) {
            // Row 4394: the line below was the only trace this left, and a person had to find the
            // money by hand. Where the payment's own order counts settled money its entries do not
            // explain, that is a fact about the order rather than about this refund's apportionment,
            // so it goes on the order's log too and the admin screen renders it with the action that
            // lowers the figure. An order whose books balance, or a payment no order carries, gets
            // nothing: the line stays the whole record there.
            const recorded = await recordSettledMarkerUnexplained(prisma, {
              refundId,
              paymentIntentId: refundPaymentIntentId,
            }).catch((error: unknown) => {
              // The log line below is what this arm had before the row existed, so a write that
              // fails must not take the line with it: the fact still reaches a person either way.
              logger.error(
                `Could not record the unexplained settled figure for refund ${refundId} on payment ${refundPaymentIntentId ?? "unknown"}: ${(error as Error)?.message}`,
              );
              return false;
            });
            logger.warning(
              `Stripe refund ${refundId} on payment ${refundPaymentIntentId ?? "unknown"} is ${refundStatus} at ${amountMinor} minor units, and no order's settled entries name it. The money is counted somewhere this id cannot reach: a person has to find it by the payment and the amount.${
                recorded ? " The order on this payment counts settled money its own entries do not explain, so the refusal is on its log." : ""
              }`,
            );
          }
        }
      }
      await redis.set(`stripe-event:${event.id}`, "processed", "EX", 86400);
      return res.status(200).json({ received: true });
    }

    // Acknowledged so Stripe stops retrying, but not silently: an event type
    // nothing here handles is how a new kind of failure goes unnoticed.
    logger.info(`Stripe event ${event.id} of type ${eventType} has no handler; acknowledged without action.`);
    return res.status(200).json({ received: true });
  } catch (error) {
    // The attempt died before it could finish: give the event back so the retry
    // that follows a 500 is handled instead of being answered as a duplicate.
    //
    // The whole of that depends on the release landing. A release that throws leaves the
    // claim in place, so the redelivery Stripe sends is answered as a duplicate of an
    // attempt that never finished, and the work this event was doing is gone. That is why a
    // failed release is not only a log line: it becomes the reason on the queue record
    // below, which is the one thing that still asks about the payment.
    let claimReleaseFailed = false;
    if (ownedEventClaim) {
      try {
        await redis.eval(RELEASE_IF_OURS, 1, ownedEventClaim.key, ownedEventClaim.value);
      } catch (releaseError) {
        claimReleaseFailed = true;
        logger.error(
          `Could not release the claim on ${ownedEventClaim.key}: ${(releaseError as Error)?.message}. ` +
            (closedDecisionAwaitingWrites
              ? "It may stay until expiry, so the retry Stripe sends will be answered as a duplicate of this attempt: the queue record below is the only thing that will ask about the payment again."
              : "It may stay until expiry, so the retry Stripe sends will be answered as a duplicate of this attempt, and nothing else asks about this event again unless a person reads this line."),
        );
      }
    }
    // Row 1523: the decision landed and the writes it decides did not, so the order rows say
    // nothing and the queue - which reads the orders - would show nothing either. The event is
    // recorded here, under a kind of its own, so a retry that never comes still leaves a person
    // something to act on. This must not replace the error that brought us here: if the queue
    // itself is what is down, the original failure is still the one Stripe has to see.
    if (closedDecisionAwaitingWrites) {
      const pending = closedDecisionAwaitingWrites;
      try {
        await recordReconciliation({
          eventId: pending.eventId,
          intentId: pending.intentId,
          kind: "dispute-closed-writes-failed",
          // The decided row is still unapplied, and a claim that could not be released is
          // why nobody will be asked about it again: the retry that would have repeated
          // these writes is answered as a duplicate. Said on the record rather than beside
          // it, because the record is what a person opens.
          ...(claimReleaseFailed ? { reason: "claim-release-failed" } : {}),
          orderIds: pending.orderIds,
        });
      } catch (queueError) {
        logger.error(
          `Stripe event ${pending.eventId} decided a closed dispute on payment ${pending.intentId} but its order writes failed, and the reconciliation queue would not take the record: ${(queueError as Error)?.message}`
        );
      }
    }
    return next(error);
  }
};

// get sellers orders
export const getSellerOrders = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const shop = await prisma.shops.findUnique({
      where: {
        sellerId: req.seller.id,
      },
    });

    if (!shop) {
      return next(new NotFoundError(MONEY_REFUSALS.noShopOnRead));
    }

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 10));
    const search = (req.query.search as string || "").trim();
    const status = req.query.status as string || "all";
    const deliveryStatus = req.query.deliveryStatus as string || "all";
    const sortBy = req.query.sortBy as string || "createdAt";
    const sortOrder = req.query.sortOrder as string || "desc";
    const dateFrom = req.query.dateFrom as string || "";
    const dateTo = req.query.dateTo as string || "";

    const skip = (page - 1) * limit;

    let whereClause: any = {
      shopId: shop.id,
      // The lifecycle cron soft-deletes abandoned orders; they are not part of
      // the seller's history.
      isDeleted: false,
    };

    if (search) {
      const searchConditions: any[] = [];
      
     
      // A hex term is the start of an order id, and the seller table prints the
      // last six characters of it, so six is the shortest term that can be the
      // id someone can see. The clause is a range over the id, which the _id
      // index answers; the `contains` that used to sit here was refused by
      // Prisma on an ObjectId field, so a hex search of six to twenty-four
      // characters failed the whole request with a 500 rather than finding
      // anything - and the try/catch around it wrapped an object literal, so it
      // could never have caught that.
      searchConditions.push(...orderIdSearchClause(search));
      
      // The term is escaped before it becomes a pattern. `contains` on the Mongo
      // connector is a regex, so an unescaped "buyer+tag@example.com" searched
      // for a pattern the buyer's address does not match - the buyer is there and
      // the search finds nothing - and an unescaped "(" or "[" is an invalid
      // pattern, which threw and answered 500. Both are the same shape as the id
      // arm above: a search that fails or misses instead of finding nothing.
      const rx = escapeRegex(search);
      searchConditions.push(
        {
          user: {
            name: {
              contains: rx,
              mode: 'insensitive'
            }
          }
        }
      );
      
      if (searchConditions.length > 0) {
        whereClause.OR = searchConditions;
      }
    }

    if (status !== "all" && status) {
      // Same set as the admin list and as the dropdown: every word an order can
      // hold. This list has the same isDeleted:false rows, and a value outside
      // the set used to be dropped without a word, so the filter answered with
      // the unfiltered list.
      if (!isOrderStatus(status)) {
        return res.status(400).json({
          message: `Unknown order status "${status}". Use one of: ${ORDER_STATUSES.join(", ")}, or "all".`,
        });
      }
      whereClause.status = status;
    }

    if (deliveryStatus !== "all" && deliveryStatus) {
      // The accepted set is the one an order can actually hold, shared with the
      // screen that offers it. This list used to carry "Processing", which no
      // order has ever held, and to omit "Ordered" and "Cancelled", which were
      // then dropped without a word: choosing one returned the unfiltered list,
      // which reads as "there is nothing to filter" rather than as a mistake.
      if (!isDeliveryStatus(deliveryStatus)) {
        return res.status(400).json({
          message: `Unknown deliveryStatus "${deliveryStatus}". Use one of: ${DELIVERY_STATUSES.join(", ")}, or "all".`,
        });
      }
      // The clause itself lives in utils/order-list-filters.ts, where the
      // optional-column walker can see it.
      whereClause = sellerDeliveryWhere(whereClause, deliveryStatus);
    }

    if (dateFrom && isNaN(new Date(dateFrom).getTime())) {
      return res.status(400).json({ message: "Invalid dateFrom value" });
    }
    if (dateTo && isNaN(new Date(dateTo).getTime())) {
      return res.status(400).json({ message: "Invalid dateTo value" });
    }

    if (dateFrom || dateTo) {
      const createdAtFilter: Record<string, Date> = {};

      // The same boundary the seller's payments screen uses, from one helper: these are calendar
      // days a person picked, and `setHours` reads the server's clock rather than the marketplace's.
      const bounds = dayBoundsIn(MARKETPLACE_TIME_ZONE, dateFrom, dateTo);
      if ((dateFrom && !bounds.gte) || (dateTo && !bounds.lte)) {
        return res.status(400).json({ message: "Invalid dateFrom value" });
      }
      Object.assign(createdAtFilter, bounds);
      whereClause.createdAt = createdAtFilter;
    }

    const orderBy: any = {};
    const validSortBy = ["createdAt", "total", "status", "deliveryStatus"];
    const validSortOrder = ["asc", "desc"];
    
    const safeSortBy = validSortBy.includes(sortBy) ? sortBy : "createdAt";
    const safeSortOrder = validSortOrder.includes(sortOrder) ? sortOrder : "desc";
    
    if (safeSortBy === "total") {
      orderBy.total = safeSortOrder;
    } else if (safeSortBy === "status") {
      orderBy.status = safeSortOrder;
    } else if (safeSortBy === "deliveryStatus") {
      orderBy.deliveryStatus = safeSortOrder;
    } else {
      orderBy.createdAt = safeSortOrder;
    }

    // The shop id, matched against both types the column holds - the same shape the payments
    // endpoint uses, because it is the same anomaly. `orders.shopId` is `String @db.ObjectId`, so a
    // typed filter coerces the value and cannot match a row written with the same id as a string;
    // on the measured shop that is 59 orders invisible to this list. A seller looking for a specific
    // order and not finding it is worse than a figure that reads low: the figure is a number they
    // might query, the list is where they look. The raw read answers the string-keyed ids and the
    // typed read is scoped to them, so every row still comes back through the relation selects.
    withShopScope(whereClause, shop.id, await stringKeyedOrderIds(prisma, shop.id));

    const [orders, total] = await Promise.all([
      prisma.orders.findMany({
        where: whereClause,
        // The rows used to go back exactly as they came, so a seller's order
        // list carried the whole order row: the reconciliation stamps, the
        // refund bookkeeping, the payment intent id, the internal notes and the
        // full shipping address snapshot. Same projection as the seller's order
        // page, plus the buyer they need to recognise the order by.
        select: {
          ...orderLineView("seller"),
          // Headline inputs are select-only; do not put them in orderLineView.
          ...ORDER_BUYER_REFUND_VIEW,
          ...ORDER_BUYER_REFUND_GUARD_VIEW,
          stateProjection: true,
          stateVersion: true,
          user: { select: orderSellerBuyerSelect() },
          items: { select: orderItemView("seller") },
        },
        orderBy,
        skip,
        take: limit,
      }),
      prisma.orders.count({
        where: whereClause,
      }),
    ]);

    const orderIds = orders.map((order) => order.id);
    const historyIds = orders
      .filter((order) => {
        const projection = order.stateProjection;
        // The cached fold does not carry the cancellation actor or cause.
        return !projectionIsCurrent(projection, order.stateVersion) || projection.status === "Cancelled";
      })
      .map((order) => order.id);
    const [eventRows, caseRows, handPaidRows] = await Promise.all([
      historyIds.length ? readOrderLog(prisma, historyIds) : [],
      orderIds.length
        ? readOrderCasesForOrders(prisma, orderIds, { orderId: 1, ...HEADLINE_CASE_SELECT }).then(
            (rows) => rows.sort(newestOpenedCaseFirst) as HeadlineCaseRow[],
          )
        : [],
      orderIds.length ? prisma.ledger_entries.findMany({
        where: { orderId: { in: orderIds }, entryType: HEADLINE_CASH_ENTRY },
        select: { orderId: true },
      }) : [],
    ]);
    const eventsByOrder = new Map<string, StoredOrderEvent[]>();
    for (const row of eventRows) {
      const event = storedHeadlineEvent(row);
      const events = eventsByOrder.get(row.orderId);
      if (events) events.push(event);
      else eventsByOrder.set(row.orderId, [event]);
    }
    const casesByOrder = new Map<string, HeadlineCaseRow>();
    for (const row of caseRows) {
      if (!casesByOrder.has(row.orderId)) casesByOrder.set(row.orderId, row);
    }
    const handPaidOrders = new Set(handPaidRows.map((row) => row.orderId));

    const totalPages = Math.ceil(total / limit);
    const hasNext = page < totalPages;
    const hasPrev = page > 1;

    res.status(200).json({
      success: true,
      orders: orders.map((order: any) => ({
        ...orderResponse(order, orderLineView("seller")),
        orderHeadline: readHeadlineForOrder(
          order,
          orderStateForScreen(order.stateProjection, order.stateVersion, eventsByOrder.get(order.id) ?? [], order.refundedMinor ?? null),
          casesByOrder.get(order.id),
          handPaidOrders.has(order.id),
          cancellationForHeadline(eventsByOrder.get(order.id) ?? []),
        ),
        user: pickSellerBuyer(order.user),
        items: order.items.map((item: any) => pickFields(item, orderItemView("seller"))),
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext,
        hasPrev,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// get order details
// ---- What an order looks like to each audience (row 231) ----
//
// Three screens read an order - the buyer's order page, the seller's and the
// admin's - and each of them used to get every column of the row plus the whole
// address row. So a buyer's own page carried the reconciliation stamps, the
// refund attempts and the payment intent id, and an address row went out with
// its owner's user id and label on it. One definition here, chosen by the
// audience that is asking, so the three cannot drift apart again.
const ORDER_LINE_VIEW = {
  id: true,
  // The number a person reads out (packages/utils/order-number.ts). It travels with every
  // order row for every audience, because the buyer, the seller and the admin have to be
  // able to name the same order with the same word - and because the screens that print it
  // are three apps reading three endpoints, so a field added to one projection and not the
  // other is how they come to disagree.
  //
  // It is a label and not a key: no route loads an order by it. See the schema comment on
  // `orders.orderNumber`.
  orderNumber: true,
  status: true,
  deliveryStatus: true,
  // The date the buyer was promised. Read by the buyer's order page, so the
  // promise is visible rather than implied.
  estimatedDeliveryAt: true,
  // Who promised it: platform_default | seller | admin_override. The date alone
  // cannot say whether it is a seller's promise or a constant this platform
  // picked, and the column's own comment says a constant must never read to a
  // buyer as the seller's promise - so the two travel together, to all three
  // audiences. Null on an order written before the column existed, which is an
  // absence to be shown as "not recorded", never as a value.
  estimatedDeliverySource: true,
  total: true,
  discountAmount: true,
  createdAt: true,
  paymentMethod: true,
  refundStatus: true,
} as const;

// The buyer's own checkout reference: payment-success filters the list by it to
// find the order the buyer just placed.
const ORDER_SESSION_VIEW = { sessionId: true } as const;

// The refusal a person has to settle, and where an admin reads it.
//
// A release refused on an order a person owes carries why, which case's close
// asked and when, and the schema's own comment on those columns said "Nothing
// reads it yet": the mark was written and no screen carried it, so an admin
// looking at a held order saw the order and no reason on it. The admin orders
// queue is where that order is listed, so the three fields travel with its rows.
//
// Admin only, and deliberately not in ORDER_LINE_VIEW: a refusal names a case
// decision and an internal queue, which is operator vocabulary. The buyer's page
// and the seller's list spread the same line view, and neither has any business
// carrying it. Exported so the projection spec can assert the select and the
// response against this one list: a case that names the fields by hand covers the
// ones it names, and this list is what a later edit grows.
export const ORDER_ADMIN_RELEASE_REFUSAL_VIEW = {
  releaseRefusedReason: true,
  releaseRefusedCaseId: true,
  releaseRefusedAt: true,
} as const;

// The six fields the three order pages render. The address row also carries its
// owner's user id, a label and a default flag; none of that belongs in an order.
const ORDER_ADDRESS_VIEW = {
  name: true,
  phone: true,
  street: true,
  city: true,
  country: true,
  zip: true,
} as const;

// The three coupon fields the order pages render. The row also carries its
// usedCount, its maxUses and the seller who made it.
const ORDER_COUPON_VIEW = {
  public_name: true,
  discountType: true,
  discountValue: true,
} as const;

// Row 1355: the admin's order screen also needs to know WHEN the code row was made.
// The order stores the code string and the amount and nothing else, and the string is
// unique, so a seller who deletes a code and creates it again leaves every old order
// resolving to the new row. createdAt after the order's own is how the screen tells.
// Admin only: the buyer's and the seller's payloads stay the three fields above.
const ORDER_ADMIN_COUPON_VIEW = { ...ORDER_COUPON_VIEW, createdAt: true } as const;

const ORDER_ITEM_VIEW = {
  productId: true,
  quantity: true,
  price: true,
  selectedOptions: true,
} as const;

// Read to decide the answer, never sent: the two ids the access checks compare,
// and the two fields the handler resolves into the address and the coupon.
// The two columns the seller's and admin's pages need to answer "can this order be closed as
// cash that never came", and which no other audience reads: whether the buyer disputed the
// delivery, and whether the courier's cash was already recorded. Select-only, like the internal
// fields below: the answer travels as `uncollectedCodClose`, and neither column is sent.
const ORDER_STAFF_CLOSE_COD_VIEW = { deliveryDisputedAt: true, cashRemittedAt: true } as const;

const ORDER_INTERNAL_FIELDS = {
  shopId: true,
  userId: true,
  shippingAddressId: true,
  couponCode: true,
  shippingAddressSnapshot: true,
  // Row 1357: the coupon's terms as they were when the order was placed. Internal like the
  // address snapshot beside it - the response carries the shaped `couponTerms`, so a surface reads
  // one field and never has to know this one's name.
  couponSnapshot: true,
  // Row 1184. Read to decide one sentence on the buyer's page and never sent: the buyer's
  // response carries `underReview` instead. The stamp's name and its reason are operator
  // vocabulary - the reason names a case decision and the timestamp names an internal
  // queue - and a buyer reading a payload should learn neither.
  needsReconciliationAt: true,
  // The other three guards the refund sweep applies. Select-only: the response carries the
  // stop, not the columns, because the stamp's name and the bank's figure are not a buyer's
  // business. See ORDER_BUYER_REFUND_GUARD_VIEW.
  fundsFrozenAt: true,
  openCaseId: true,
  chargebackLostAt: true,
  chargebackLostMinor: true,
} as const;

// Who promised the delivery date. `String?` on Mongo enforces null versus string
// and nothing else, so "" is legal at the boundary: one writer assigns from a
// ternary of these three literals today, and a second writer doing
// `req.body.source ?? ""` would keep every assertion green while an absence
// became a value a screen could print. Normalising at the read means no page can
// see that whatever a writer does, and an unrecognised value reads as "not
// recorded" rather than as a token nobody meant to send.
const DELIVERY_SOURCES = new Set(["platform_default", "seller", "admin_override"]);

export const deliverySourceOf = (value: unknown): string | null =>
  typeof value === "string" && DELIVERY_SOURCES.has(value) ? value : null;

/** One response row: the view's fields, with the reads that need normalising normalised.
 *  Every handler that answers with a line goes through here, so a field the type
 *  cannot hold correctly cannot reach one screen and not another. */
export const orderResponse = <V extends Record<string, true>>(
  order: any,
  view: V,
): { [K in keyof V]: any } & { estimatedDeliverySource: string | null } => ({
  ...pickFields(order, view),
  estimatedDeliverySource: deliverySourceOf(order?.estimatedDeliverySource),
}) as { [K in keyof V]: any } & { estimatedDeliverySource: string | null };

export type OrderAudience = "buyer" | "seller" | "admin";

// The fields a view carries, keyed by the audience that asks for them.
//
// These functions were annotated `Record<string, true>`, which kept the values and threw
// the keys away: the object carried `refundSettledMinor` at runtime and the compiler said
// the property did not exist, so the case asserting it (row 1718's buyer figure) passed
// and the spec type-check gate failed it. The types below are read off the same consts
// each body spreads, so what the runtime carries and what the compiler sees are one set,
// and an audience's own fields are not in another audience's type.
type ByAudience<Buyer, Seller, Admin> = { buyer: Buyer; seller: Seller; admin: Admin };

type LineFor<A extends OrderAudience> = ByAudience<
  typeof ORDER_LINE_VIEW & typeof ORDER_SESSION_VIEW & { shippingAddressId: true; deliveryDisputedAt: true },
  typeof ORDER_LINE_VIEW,
  typeof ORDER_LINE_VIEW
>[A];

type ItemFor<A extends OrderAudience> = ByAudience<
  typeof ORDER_ITEM_VIEW,
  typeof ORDER_ITEM_VIEW & { personalizationData: true },
  typeof ORDER_ITEM_VIEW
>[A];

// The buyer arm names every const `orderDetailLineView` spreads for the buyer, and it did not name
// the refusal view: the spread was there and the type was not, so `refundProviderRefusedAt` - sent to
// the buyer's page since #2912 - was absent from the type and every reader of it in a spec or a
// consumer was a compile error waiting for the first one to ask. The cast below hid it, which is the
// defect this type exists to prevent (see the note above `ByAudience`). A field added to the body
// without its const here is invisible to the compiler and to every case.
type RefundFor<A extends OrderAudience> = ByAudience<
  typeof ORDER_BUYER_REFUND_VIEW & typeof ORDER_BUYER_REFUND_COMMITMENT_VIEW & typeof ORDER_BUYER_REFUND_UNATTRIBUTED_VIEW & typeof ORDER_BUYER_REFUND_REFUSAL_VIEW,
  typeof ORDER_SELLER_REFUND_VIEW,
  typeof ORDER_ADMIN_CHARGEBACK_LOSS_VIEW & typeof ORDER_ADMIN_REFUND_VIEW & typeof ORDER_ADMIN_RECEIPT_VIEW & typeof ORDER_ADMIN_CLOSE_NOTE_VIEW
>[A];

type DetailLineFor<A extends OrderAudience> = LineFor<A> & RefundFor<A>;

/**
 * The two columns the cash door's answer is computed from, typed per audience.
 *
 * The spread below has to be cast to this: a conditional spread over a generic `A` types the
 * property as optional (`true | undefined`) even on the arms where the key is always there, and
 * an optional key is a weaker claim than the one this object makes - it says "may be present"
 * about a read the code always performs. Named here so the type says exactly what the select
 * does: absent for the buyer, both keys present for the staff.
 */
type CloseCodFor<A extends OrderAudience> = ByAudience<
  // `Record<never, never>` rather than `{}`: the lint rule refuses the empty-object type because
  // it admits `0` and `""` as well as objects, and this arm means "no extra columns", which the
  // never-keyed record says exactly. The cast below is unchanged.
  Record<never, never>,
  typeof ORDER_STAFF_CLOSE_COD_VIEW,
  typeof ORDER_STAFF_CLOSE_COD_VIEW
>[A];

/**
 * The columns an order page may see. `shippingAddressId` is the buyer's own, and
 * so is `deliveryDisputedAt`: it says whether a delivery case is open, which is
 * what decides if the buyer's page still offers "There's a problem". A case
 * opened in another tab, or by a click whose answer was lost, is only readable
 * from here - the page's own state cannot know it. The seller and admin screens
 * do not render it, so it stays off their projection.
 */
export const orderLineView = <A extends OrderAudience>(audience: A): LineFor<A> => ({
  ...ORDER_LINE_VIEW,
  ...(audience === "buyer"
    ? { ...ORDER_SESSION_VIEW, shippingAddressId: true, deliveryDisputedAt: true }
    : {}),
}) as LineFor<A>;

/** The line-item fields, and the personalisation only the seller has to make. */
export const orderItemView = <A extends OrderAudience>(audience: A): ItemFor<A> =>
  (audience === "seller"
    ? { ...ORDER_ITEM_VIEW, personalizationData: true }
    : { ...ORDER_ITEM_VIEW }) as ItemFor<A>;

// The line items of ONE order, as the detail read and the detail response both see them.
//
// The admin's case-refund form names the lines a refund gives back (`lineIds`,
// case-rules.ts allocateDecisionLines) and cannot name a line it was never given, so the
// admin's detail items carry the line's own id.
//
// It is added here rather than on `orderItemView`, because that projection is per audience
// and not per endpoint: the admin's recent-orders list reads the same arm, has no form, and
// has no use for a line id, and tests/unit/order-projection.spec.ts pins that list's exact
// keys. The buyer's and the seller's detail items are unchanged, and
// tests/unit/admin-order-line-id.spec.ts pins both facts.
export const orderDetailItemView = <A extends OrderAudience>(audience: A) =>
  (audience === "admin"
    ? { ...ORDER_ITEM_VIEW, id: true }
    : orderItemView(audience)) as ItemFor<A> & { id?: true };

// The refund figures the seller's own order page prints (row 1222).
//
// They are not on ORDER_LINE_VIEW because the other two audiences do not render
// them - the buyer's page has its own refund copy, and an admin's detail reads only
// the committed figure (row 1354) - and the seller's order LIST does not either, so
// this is added to the detail only.
//
// `refundedMinor` is what a refund committed, `refundSettledMinor` is what
// actually went back, `refundOwedMinor` is what is still owed to the buyer and
// `refundUnattributedAt` says money moved with no amount recorded on the row.
// The page must not price any of that itself: `netRevenueOf` already answers
// "what did this order keep" for every dashboard, and a second definition on a
// screen is how the Payments page came to disagree with the revenue card
// (row 407). It is sent to the seller, whose money it is. The admin's detail carries
// `refundedMinor` alone, added by ORDER_ADMIN_REFUND_VIEW below (row 1354); the other
// three stay the seller's.
const ORDER_SELLER_REFUND_VIEW = {
  refundedMinor: true,
  refundSettledMinor: true,
  // The figure it stood at when this row's cap was written, so a reader can tell
  // money that settled since the cap from money that settled before it (row 1300).
  refundSettledBaseMinor: true,
  refundOwedMinor: true,
  refundUnattributedAt: true,
  // Row 1272: when the bank decided a chargeback, not what it decided or how much it
  // took. The seller's page cannot tell an open dispute from a lost one without it: the
  // close records the loss and, on the two paths that act on a refund state, clears it
  // (reconciliation.ts:845-854, :817-827), so an ordinary lost chargeback arrives with no
  // status at all while a row that reached the close with any other status keeps it - a
  // "failed" or "manual_pending" row can carry the loss beside its status - and the card
  // kept telling the seller the payment could still be taken back after it already had been.
  // The timestamp only: the reason, the amount and the bank's case stay off this view.
  chargebackLostAt: true,
} as const;

// The bank's loss record, for the admin's order detail.
//
// A lost chargeback carries this timestamp, and the close takes the refund status off the row
// on the two paths that act on one: the "disputed" stamp (:845-854) and the queued refund it
// cancels when the provider shows nothing live (:707-751, :817-827). A row that reaches the
// close with any other status keeps it, so "failed" or "manual_pending" can sit beside a loss,
// and a "disputed" status beside one is legacy data - rows closed before row 1102 on
// 8 December, when the clear did not exist. So the status cannot tell an admin reading the
// order whether the money is still in dispute or already gone. The seller's card has read this
// timestamp since row 1272 for exactly that reason; the admin's detail view was the one still
// missing it.
//
// The timestamp only, and admin only: the reason the bank gave and the amount it took stay
// on the reconciliation queue, and the buyer's page has its own refund words.
const ORDER_ADMIN_CHARGEBACK_LOSS_VIEW = { chargebackLostAt: true } as const;

/**
 * The receipt-reminder facts, for the admin's order page and no other audience.
 *
 * A delivered COD order that nobody confirmed is the row an operator has to look at when a
 * buyer says they were never asked, and until now the two columns were written by the
 * lifecycle job and read by nothing - the same shape as a column added now and read never.
 * Both go: the sent stamp is what stops a second reminder, and the attempt is what the
 * day-7 auto-confirm requires, so the pair is what distinguishes "reminded, no answer" from
 * "the send failed, so the buyer was never reached".
 *
 * Admin-only because neither is the buyer's business: the buyer's page says what happened to
 * their order, not how many times we tried to ask them.
 */
const ORDER_ADMIN_RECEIPT_VIEW = {
  // The buyer's own receipt, and the reason it is on the admin read: the admin screen draws the
  // "record the buyer's confirmation" control only where the route would accept it, and its gate is
  // `delivered && !deliveryConfirmedAt && !deliveryDisputedAt`. Without this column the first half
  // of that gate was always true on the admin payload, so the button rendered on an order that
  // already had a receipt and only the route's own refusal stopped the second write. The refusal
  // stays - it is the guard, not the screen - but a screen that offers a control it knows will be
  // refused is a defect of its own, and the field is what lets the gate do its job.
  deliveryConfirmedAt: true,
  deliveryConfirmReminderSentAt: true,
  deliveryConfirmReminderAttemptedAt: true,
} as const;

// What a refund committed, for the admin's order detail (row 1354).
//
// The state word alone says a refund happened; it cannot say whether the whole order
// came back or half of it, so a full refund, a partial one and a paid order printed the
// same gross total. The figure is `refundedMinor`, the same one the seller's page and
// the payments page read - one definition, no arithmetic on the screen.
//
// Why this does not contradict "the amount stays on the reconciliation queue": that
// queue is a work list. It answers `stampedOrderWhere()`, so an order leaves it the
// moment a person clears it - which is exactly when an admin opening the order later
// needs the figure. The decision does survive for the money the bank took on a lost
// chargeback: `closeLostChargeback` writes no refunded amount on purpose
// (reconciliation.ts:641-643), so that figure is not a refund and stays on the queue's
// own record.
// Row 1442's columns, read back to the admin page that renders the control.
//
// The write was right and the control was right and the two could not meet: the detail read
// selected none of these, so the page's disabled state and its "Hand payout already declared"
// label could never render. A declared order came back looking undeclared, and the button said
// "Declare the refund was paid by hand" over a fact the row already carried - the operator only
// learned otherwise by clicking, as a 409. A field a control renders has to be in the read the
// control is drawn from, which is why the case for this is on the payload and not on the route.
const ORDER_ADMIN_HAND_PAYOUT_VIEW = {
  handPayoutUnrecordedDeclaredAt: true,
  handPayoutUnrecordedDeclaredBy: true,
  handPayoutUnrecordedNote: true,
} as const;

const ORDER_ADMIN_REFUND_VIEW = {
  refundedMinor: true,
  // What actually went back, not what was committed. The admin header's own verdict used to
  // read the status alone, which made it disagree with netRevenueOf - the figure every
  // dashboard and the seller's page subtract - on any row whose money moved without a
  // status. Reading the same column the revenue rule reads is what lets the card and the
  // seller's figure answer the same question.
  refundSettledMinor: true,
  // Money moved and the row cannot say how much (written at :2947, cleared when a later pass
  // attributes it). netRevenueOf counts that order as no revenue at all rather than at full
  // value, so a card that never saw the stamp would print "Total Paid" over an order the
  // seller's own figure values at zero - the same disagreement the settled marker fixed. The
  // stamp, not a figure: it says a refund happened without claiming an amount.
  refundUnattributedAt: true,
  // The provider answered none on a row whose own figure records a refund that really went back
  // (row 4,439). The close keeps the refund priced instead of erasing it, and this stamp is what
  // stops the row reading as an ordinary refund the provider confirmed: the two facts are both
  // true, and a person acting on the row has to be able to see that the provider disagrees. Without
  // a reader here the marker would be a flag nobody sees, and the contradiction would live only in
  // the log the row's own screen never shows.
  refundProviderSaidNoneAt: true,
} as const;

/**
 * The sentence a close wrote onto the order, for the admin's page and no other audience.
 *
 * A row closed on a recorded chargeback loss can leave money unsent, and this column is where the
 * three figures live - what the order promised, what the bank returned, what will not be sent.
 * Admin-only, and for two different reasons on the other two pages. The buyer is told what happened
 * in the notice the close sends, which names no figure; this is the operator's record of a figure
 * that was not sent, and a buyer reading "200.00 EGP is not being sent" on their order page would be
 * reading our internal arithmetic rather than their refund. The seller is not told at all: the loss
 * is already on their wallet as a chargeback, and a note on the order would be the same fact in a
 * second vocabulary, priced from the buyer's side.
 *
 * The column was selected for this audience before it was sent - the detail read carried it and
 * `orderResponse` builds the payload from this list, so the page rendered nothing. One field, one
 * place: the select spreads this same const.
 */
const ORDER_ADMIN_CLOSE_NOTE_VIEW = { refundNote: true } as const;

// What the buyer's own page needs to say that part of an order came back. The seven
// refund states are whole-order words: none of them describes an order that still reads
// Paid while some of its money has been returned, which is the shape a partial refund
// leaves behind. The one figure that sentence needs is the SETTLED amount - money that
// actually moved. `refundedMinor` is not it: it counts a decision's commitment from the
// moment the decision is made, so a payout still pending would read as money in the
// buyer's hand before anything moved. No other refund field goes to the buyer.
const ORDER_BUYER_REFUND_VIEW = { refundSettledMinor: true } as const;

/**
 * The buyer's detail carries the committed figure as well, and that is a reversal of the
 * paragraph above - so the reason goes here rather than in a commit nobody reads again.
 *
 * The settled column answers "how much of this came back". It cannot answer the question the
 * page asks one line later: how much of the committed refund is STILL to be paid. That is
 * committed less settled, and with the settled figure alone the remainder came out null and
 * the block printed no owed line at all. The live stack measured it on a hand-pending row the
 * app's own routes wrote: 8000 in the column, 3000 settled, and no line on the buyer's screen;
 * injecting the committed figure into the same response made it print "Refund owed 50.00 EGP"
 * and the finish line above it.
 *
 * What does NOT change is the rule the settled figure exists for. Nothing on the buyer's page
 * states a commitment as money returned: the page prints this figure only inside the sentence
 * that names it as still to be paid, and the settled column remains the one that answers what
 * came back. The field is the input to a subtraction, not a second answer to the first question.
 *
 * Detail only. The list row computes no remainder, so the figure would ride on a response that
 * reads nothing - which is the shape this file's views exist to prevent.
 */
const ORDER_BUYER_REFUND_COMMITMENT_VIEW = { refundedMinor: true } as const;

/**
 * The mark that says the buyer's refund figures cannot be priced, on their own detail.
 *
 * `refundSettledMinor` is printed by the buyer's money block as money that came back, and on an
 * unattributed row that figure is one nobody can vouch for: `refundUnattributedAt` is written when
 * money moved and the row cannot say how much. The seller's and the admin's views have carried it
 * since the money block was written; the buyer's did not, so the one surface that prints the figure
 * to the person whose money it is had no way to apply the blocking rule and printed it plain.
 *
 * With the mark present the block falls back to the fold's answer, which does not say a refund is
 * complete. Without it the block can only print the number, and a number we do not trust is worse
 * than the sentence that says what the log knows.
 *
 * Detail only: the list row prints no figure, so the mark would ride on a response that reads it
 * for nothing.
 */
const ORDER_BUYER_REFUND_UNATTRIBUTED_VIEW = { refundUnattributedAt: true } as const;

/**
 * The refund sweep's three guards, for the buyer's own detail and list rows.
 *
 * Select-only, and it exists because both of those screens print a sentence the guards
 * falsify: the detail says "we will try again" on an unverified row and the list labels it
 * "Checking your refund", and a row a guard has stopped is a row the sweep will not ask
 * again. Neither screen can derive this - the guards are columns, and the fold reads
 * order_events only - so the row is read here and the answer travels as one field. The
 * columns themselves are never sent. See @packages/utils/refund-sweep.
 */
const ORDER_BUYER_REFUND_GUARD_VIEW = {
  needsReconciliationAt: true,
  fundsFrozenAt: true,
  openCaseId: true,
  chargebackLostAt: true,
  chargebackLostMinor: true,
  // Read for the buyer's own detail, where it is now sent: see ORDER_BUYER_REFUND_REFUSAL_VIEW
  // below for why the page has to have it. On the LIST this select reads it to choose the
  // label, and the label is what travels.
  refundProviderRefusedAt: true,
} as const;

/**
 * The refusal stamp, sent to the buyer on their order detail.
 *
 * It is here because without it the page cannot say the true sentence, and neither field it
 * already had can stand in for it. `refundStatus` answers `manual` for a refund the provider
 * refused - a refusal is written as `manual` plus this stamp - so the page printed the hand
 * sentence, which reads as a choice the buyer was offered. `refundFailed` cannot choose between
 * the two failures it folds: it is true for a case's own failed refund as well, so a page reading
 * it would call a case failure a refusal.
 *
 * Sent rather than turned into a second derived boolean, because `providerRefusedRefund` is the
 * one place that pairs the stamp with the status a refusal leaves behind, and a boolean computed
 * on the server and paired again on the client would be that rule in two places. The page reads
 * the field through that reader and never names the column itself - the same rule the operator
 * copy follows.
 */
const ORDER_BUYER_REFUND_REFUSAL_VIEW = {
  refundProviderRefusedAt: true,
  // The kind travels with the stamp to the buyer too, and only as a select: the page never renders
  // it. `providerRefusedRefund` asks it to tell a refused send from a refused check, and the buyer's
  // word is derived from that answer in the browser (`refundWordInsteadOfPaid` -> `refundStatusOf`),
  // so a payload carrying the stamp and not the kind answers "a send was refused" for a check that
  // was never sent. Sending the derived word instead would hide the same gap one layer down: the
  // next sentence added here would have no way to tell which of the two it was given.
  refundRefusalKind: true,
} as const;

/**
 * The line view the order DETAIL answers with: the audience's own fields, plus
 * the refund figures the seller's page prints, and the bank's loss record and the
 * committed figure the admin's page reads. The select and the response both use this, so the two
 * cannot drift.
 */
export const orderDetailLineView = <A extends OrderAudience>(audience: A): DetailLineFor<A> => ({
  ...orderLineView(audience),
  ...(audience === "buyer"
    ? {
        ...ORDER_BUYER_REFUND_VIEW,
        ...ORDER_BUYER_REFUND_COMMITMENT_VIEW,
        ...ORDER_BUYER_REFUND_UNATTRIBUTED_VIEW,
        ...ORDER_BUYER_REFUND_REFUSAL_VIEW,
      }
    : {}),
  // The buyer's own receipt confirmation, and the reason it is sent: their page has to tell a
  // delivered cash order whose cash is still owed from one whose cash is already accounted for,
  // and the only record of that on a row with no log is this column. The two receipt writers
  // set it in the same statement as `status: Paid` - the buyer's own confirm, and the lifecycle
  // auto-confirm, which is itself gated on `cashRemittedAt` - so on a row with no log it says
  // "the cash was accounted for" without reading a status word for it.
  //
  // It is not proof on its own, and the page's comment says so: the seller's dispute resolution
  // writes this column too, when an admin resolves a dispute as delivered, and that says nothing
  // about whether the buyer paid. That path appends an event, so a row it touches has a log and
  // the page's no-log gate never sees it. `cashRemittedAt` stays staff-only: it is the column
  // behind the close door, and the buyer's page offers no door.
  ...(audience === "buyer" ? { deliveryConfirmedAt: true } : {}),
  ...(audience === "seller" ? ORDER_SELLER_REFUND_VIEW : {}),
  ...(audience === "admin"
    ? {
        ...ORDER_ADMIN_CHARGEBACK_LOSS_VIEW,
        ...ORDER_ADMIN_REFUND_VIEW,
        ...ORDER_ADMIN_RECEIPT_VIEW,
        ...ORDER_ADMIN_HAND_PAYOUT_VIEW,
        ...ORDER_ADMIN_CLOSE_NOTE_VIEW,
      }
    : {}),
}) as DetailLineFor<A>;

/** The query for one order: what the page sees, plus what the handler needs. */
export const orderDetailSelect = <A extends OrderAudience>(audience: A) => ({
  ...orderDetailLineView(audience),
  ...ORDER_INTERNAL_FIELDS,
  // Row 1326's neighbour. The admin's order page names the buyer and never named the
  // shop, so a person arriving from a queue row could not tell whose order it was. The
  // shop is read for the admin arm alone: it is not the buyer's or the seller's payload,
  // and the seller is the shop.
  ...(audience === "admin" ? { shop: { select: ORDER_ADMIN_SHOP_VIEW } } : {}),
  // Staff-only: the buyer's page offers no door, so it is not handed the columns behind one.
  ...((audience === "buyer" ? {} : ORDER_STAFF_CLOSE_COD_VIEW) as CloseCodFor<A>),
  // One definition of the item fields for the query and the response, so the
  // two cannot drift: the seller's screens show the personalisation, the
  // buyer's and the admin's do not.
  items: { select: orderDetailItemView(audience) },
});

/**
 * The list query: one row per order, no line items and no address.
 *
 * The settled refund figure rides here for the buyer's list only, because a list row
 * that says "Paid" for an order whose own page shows money back is two answers about
 * one payment. No other refund field goes to the list.
 *
 * The audience is a parameter rather than the caller's business, the same shape
 * `orderDetailLineView` takes: today both call sites are `getUserOrders`, but a staff
 * caller must now say "seller" or "admin" and get nothing buyer-only, instead of
 * inheriting it because it happened to call a function with no argument.
 */
/**
 * The list query: the row the response is picked from, plus the refund-sweep guards the
 * label needs and the response must not carry.
 *
 * The response is a pick over orderListSelect, so anything added there is sent. The guards
 * are read to choose the label and never leave the server, which is why they are here and
 * not on that view.
 */
export const orderListQuerySelect = (audience: OrderAudience) => ({
  ...orderListSelect(audience),
  ...(audience === "buyer" ? ORDER_BUYER_REFUND_GUARD_VIEW : {}),
});

export const orderListSelect = (audience: OrderAudience) => ({
  ...ORDER_LINE_VIEW,
  ...ORDER_SESSION_VIEW,
  ...(audience === "buyer" ? ORDER_BUYER_REFUND_VIEW : {}),
});

// The admin order search's buyer and shop: the name the column prints and the
// id that identifies the row for a follow-up, and nothing else. The user row
// carries an email, a phone, a role, a token version and three flags; the shop
// row carries its address, its seller id, its banner and its social links.
// `omit: { password: true }` was the only guard, so every field added to the
// user model later arrived on this search by default.
const ORDER_ADMIN_BUYER_VIEW = { id: true, name: true } as const;

// The admin order DETAIL's buyer: the person support has to reach. The list
// narrows its buyer to {id, name} on purpose, and the detail is the one place
// the email belongs. No id: the page renders the name and the email.
const ORDER_ADMIN_DETAIL_BUYER_VIEW = { name: true, email: true } as const;

export const pickAdminDetailBuyer = (buyer: any) =>
  buyer ? pickFields(buyer, ORDER_ADMIN_DETAIL_BUYER_VIEW) : null;
const ORDER_ADMIN_SHOP_VIEW = { id: true, name: true } as const;

// The buyer on a seller's order list: the name they recognise the order by, and
// the avatar. Never the email. A seller who has the buyer's address can take the
// sale off the platform, so the owner decided sellers do not see it or search by
// it. The response carries only what this view lists, so the field cannot reach
// the seller by default.
const ORDER_SELLER_BUYER_VIEW = { id: true, name: true } as const;

// The buyer on an admin list that identifies them for support: name and email.
const ORDER_BUYER_VIEW = { id: true, name: true, email: true } as const;

export const orderSellerBuyerSelect = (): Record<string, any> => ({
  ...ORDER_SELLER_BUYER_VIEW,
  avatar: { select: { url: true } },
});
export const orderBuyerSelect = (): Record<string, any> => ({ ...ORDER_BUYER_VIEW });

export const orderAdminBuyerSelect = (): Record<string, any> => ({ ...ORDER_ADMIN_BUYER_VIEW });
export const orderAdminShopSelect = (): Record<string, any> => ({ ...ORDER_ADMIN_SHOP_VIEW });

export const pickSellerBuyer = (buyer: any) => {
  if (!buyer) return null;
  return {
    ...pickFields(buyer, ORDER_SELLER_BUYER_VIEW),
    avatar: buyer.avatar ? { url: buyer.avatar.url } : null,
  };
};

export const pickBuyer = (buyer: any) => {
  if (!buyer) return null;
  return pickFields(buyer, ORDER_BUYER_VIEW);
};

/** Keeps only the listed fields, so a wider query cannot widen the response. */
export const pickFields = (row: any, fields: Record<string, true>) =>
  Object.fromEntries(Object.keys(fields).map((key) => [key, row?.[key]]));

export const pickAddress = (address: any) => (address ? pickFields(address, ORDER_ADDRESS_VIEW) : null);

export const getOrderDetails = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = pathParam(req, "id");
    
    
    const isValidObjectId = /^[0-9a-fA-F]{24}$/.test(orderId);
    
    if (!isValidObjectId) {
      return next(new NotFoundError("Invalid order ID format. Expected MongoDB ObjectId (24 characters)."));
    }
    
    const audience: OrderAudience =
      req.role === "seller" ? "seller" : req.role === "admin" ? "admin" : "buyer";

    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      // The state snapshot is read for every audience and never sent: `orderResponse`
      // builds the payload from the audience's own field list, so a wider query cannot
      // widen a response.
      select: {
        ...orderDetailSelect(audience), stateProjection: true, stateVersion: true,
        ...(audience === "buyer"
          ? {
              deliveredAt: true,
              isDeleted: true,
              reconciliationKind: true,
              reconciliationReason: true,
              // The refusal stamp used to be read here and withheld from the response. It now
              // travels on the line view (ORDER_BUYER_REFUND_REFUSAL_VIEW), so the select and the
              // response cannot disagree about whether the buyer's page has it.
            }
          : {}),
        // The admin's own page draws the same second line the admin list does, so the same stamp
        // is read for that audience. Read and turned into a sentence on the server, never sent
        // raw: the page prints what it is sent, exactly as it does with the word above it.
        //
        // The kind is read beside it, because the stamp alone cannot answer the question the two
        // readers here ask it. Both refusals write a stamp, so a row carrying one and no kind reads
        // as a refused SEND - which is how a refused check reached this page with the send's line,
        // and, on the shape the cancel door writes for a permanently unreadable refund (no stamp,
        // kind `refused_check`), with no line at all: `providerRefusalOf` had nothing to fall back
        // on. Read and never sent, like the stamp above it: the page prints the sentences.
        ...(audience === "admin" ? { refundProviderRefusedAt: true, refundRefusalKind: true } : {}),
      },
    });
    if (!order) {
      return next(new NotFoundError("Order not found with this id!"));
    }

    if (req.role === "seller") {
      const shop = await prisma.shops.findUnique({
        where: { sellerId: req.seller.id },
        select: { id: true },
      });
      if (!shop || order.shopId !== shop.id) {
        return res.status(403).json({ message: MONEY_REFUSALS.orderNotFromThisShopRead });
      }
    } else if (req.role === "user") {
      if (order.userId !== req.user?.id) {
        return res.status(403).json({ message: MONEY_REFUSALS.orderOtherAccountRead });
      }
    } else if (req.role !== "admin") {
      return res.status(403).json({ message: MONEY_REFUSALS.accountKindUnknownRead });
    }

    // The buyer, for an admin only: support cannot reach the person who paid
    // without an address to write to, and the detail is the one place the email
    // belongs - the list keeps its {id, name}.
    const [shippingAddress, coupon, adminBuyer] = await Promise.all([
      order.shippingAddressId
        ? prisma.address.findUnique({
            where: { id: order.shippingAddressId },
            select: ORDER_ADDRESS_VIEW,
          })
        : Promise.resolve(null),
      order.couponCode
        ? prisma.discount_codes.findUnique({
            where: { discountCode: order.couponCode },
            // Only the three fields the order screens render. The whole row
            // used to go out with the order, so a buyer's own order page
            // carried the code's usedCount and maxUses (how many times it has
            // been used and how many are allowed) and the seller's id.
            select: audience === "admin" ? ORDER_ADMIN_COUPON_VIEW : ORDER_COUPON_VIEW,
          })
        : Promise.resolve(null),
      audience === "admin" && order.userId
        ? prisma.users.findUnique({
            where: { id: order.userId },
            select: ORDER_ADMIN_DETAIL_BUYER_VIEW,
          })
        : Promise.resolve(null),
    ]);

    // What the case knows about this refund and the order's own status cannot
    // say: whether the money was handed over in cash rather than sent back to a
    // card, and whether a provider refund failed while the order still reads Paid
    // with no refund line at all. Read here, beside the order, because the buyer's
    // page renders both from this response.
    // The case is read for the admin as well, and for a different reason: a refund
    // recorded through a case writes the case and not the order's refund status
    // (case-decision.ts:936), so the admin header can hold a case that reads refunded
    // over an order row that carries nothing. Without this the header states the
    // order's silence as if it were the whole truth, while the panel below it says
    // the refund cannot be priced. The ledger row stays the buyer's: it is how the
    // buyer's page names cash, and the admin reads the order's own money fields.
    const [refundLedgerRow, refundCase, sellerRefundCase, earningRow] = await Promise.all([
      audience === "buyer"
        ? prisma.ledger_entries.findFirst({
            where: { orderId, entryType: HEADLINE_CASH_ENTRY },
            select: { id: true },
          })
        : Promise.resolve(null),
      audience === "buyer"
        // Both id types: a case whose `orderId` holds a plain string is the newest case on this
        // order as much as an ObjectId one is, and the typed read answered it as no case at all.
        ? readOrderCases(prisma, orderId)
            .then((rows) => rows.sort(newestOpenedCaseFirst))
            .then((rows) => (rows.length ? (pickFields(rows[0], HEADLINE_CASE_SELECT) as HeadlineCaseRow) : null))
        : audience === "admin"
          ? readOrderCases(prisma, orderId)
              // Not the newest case: the one carrying the refund evidence. An order with an
              // older case decided with a refund and a newer case still open answers the
              // buyer's question with the newer one - "has this been answered" - and the
              // admin's question with the older one - "where is this refund's evidence".
              // Taking the newest for the admin returned a case with no refund status and
              // left the header silent on exactly the orders a case is the evidence for, or
              // printed another case's state as this order's.
              //
              // The filter asks the positive question - does this case carry a state in the
              // refund vocabulary - because "carries a refund status" excluded nothing:
              // case-decision.ts:1645 initialises the case's refund status to "none" and
              // :1975 writes it on every decision, so a case that refunded nothing still has
              // a value there, and a null check kept every one of them. REFUND_STATES is the
              // same list the card's own guard reads, so the read and the row cannot disagree
              // about what counts as a refund.
              //
              // Both id types, for the same reason: a case holding a string `orderId` answered
              // as no case, so the header stayed silent on exactly the orders a case is the
              // evidence for. The predicate stays at this call site because it is this reader's
              // own question. Ordered by the decision first - the key this read named - and ties
              // now resolve by `openedAt` and then `_id` rather than by whatever the engine
              // answered, which is the one behaviour change in this read.
              .then((rows) =>
                rows
                  .filter((row: any) => isRefundState(row.refundStatus, REFUND_STATES))
                  .sort(newestDecidedCaseFirst),
              )
              .then((rows) =>
                rows.length
                  ? pickFields(rows[0], {
                      // The id as well, because the ledger row that records a hand payout is scoped
                      // to the case rather than to the order: an order can carry more than one case,
                      // and the card speaks for the case that carries the refund evidence.
                      id: true,
                      refundStatus: true,
                      decisionOutcome: true,
                      decidedAt: true,
                      reasonCode: true,
                    }) as HeadlineCaseRow
                  : null,
              )
              // The read sits inside the handler's Promise.all, so a rejection here used to
              // reject the whole detail and answer with no JSON at all - an admin opening one
              // order got a 500 where the page had rendered before this read existed. A case
              // read that fails is the same answer as a case that is not there: no field, and
              // the card falls back to the order's own row. Logged, because a read that keeps
              // failing is not the same thing as an order with no case.
              .catch((err: unknown) => {
                logger.warning(
                  `admin order detail: case read failed for order ${orderId}: ${(err as Error)?.message ?? String(err)}`,
                );
                return null;
              })
          : Promise.resolve(null),
      audience === "seller" && chargebackLossRecorded(order)
        ? readOrderCases(prisma, orderId)
            .then((rows) =>
              rows
                // The order must still record the bank loss; an old close reference is
                // not evidence that the bank kept the money after a reinstatement.
                // Pick the latest refund case before classifying its reason. Searching
                // for the chargeback first could put an old case over a newer refund.
                .filter(
                  (row: any) =>
                    row.shopId === order.shopId && isRefundState(row.refundStatus, REFUND_STATES),
                )
                // The three-key ordering this read always asked for, by name: two cases decided
                // in the same millisecond are told apart by when they opened, then by creation.
                .sort(newestDecidedCaseFirst),
            )
            .then((rows) =>
              rows.length
                ? // The structured close reason, not the reference: the reference is the admin's
                  // prose and this payload must not be able to carry it at all.
                  pickFields(rows[0], { refundStatus: true, refundCloseReason: true })
                : null,
            )
            .catch((err: unknown) => {
            logger.warning(`seller order detail: refund case read failed for order ${orderId}: ${(err as Error)?.message ?? String(err)}`);
            return null;
          })
        : Promise.resolve(null),
      // The shop's own earning row for this order, for the buyer's page only: its `availableAt` is
      // the date the seller is paid, written by the ledger from the same arithmetic the wallet
      // reads. The buyer's sentence used to say "the shop is paid on our usual schedule" - the one
      // money sentence on a page that dates everything else - and a buyer deciding whether to press
      // is deciding about their seller's money, so it gets the date. Read, never derived: a page
      // that priced the release itself would be a second copy of the rule, and the first place it
      // would drift is the anchor this pull just moved.
      audience === "buyer"
        ? prisma.ledger_entries
            .findFirst({
              where: { orderId, idempotencyKey: earningKeyOf(orderId) },
              select: { availableAt: true },
            })
            .catch((err: unknown) => {
              logger.warning(
                `buyer order detail: earning read failed for order ${orderId}: ${(err as Error)?.message ?? String(err)}`,
              );
              return null;
            })
        : Promise.resolve(null),
    ]);

    // The date the shop is paid, when the ledger has dated it. Absent while the order has no earning
    // row yet - undelivered, unremitted cash, or a destination charge - and the page then says what
    // it said before rather than inventing a date.
    const shopPaidAt = earningRow?.availableAt ? new Date(earningRow.availableAt) : null;

    // Whether a person paid this case's refund by hand. The card names the payer, so it needs the
    // same fact the case panel reads, and it asks the same helper the panel's read asks, so the two
    // screens cannot put two questions to the ledger and print two answers (row 2617: the card said
    // "Refund paid by hand" over a panel that said "Refund issued").
    //
    // A failed lookup leaves the field off the payload rather than answering false: the card has a
    // word for "the payer is not known", and a false answer would make it claim the ledger was asked
    // and held nothing.
    let refundCaseHandPayout: boolean | undefined;
    if (audience === "admin" && refundCase && "id" in refundCase && typeof refundCase.id === "string") {
      refundCaseHandPayout = await handPayoutRecordedForCase(refundCase.id).catch((err: unknown) => {
        logger.warning(
          `admin order detail: hand payout lookup failed for order ${orderId}: ${(err as Error)?.message ?? String(err)}`,
        );
        return undefined;
      });
    }

    // The snapshot is a Json blob written at checkout: it is narrowed the same
    // way the address row is, so the fallback cannot carry more than the row.
    const finalShippingAddress =
      pickAddress(shippingAddress) || pickAddress(order.shippingAddressSnapshot);

    const mayReadSupport = audience === "buyer" && !req.user?.isDeleted && !order.isDeleted;
    const productIds = Array.from(new Set(order.items.map((item: any) => item.productId).filter(Boolean)));
    const products =
      productIds.length > 0
        ? await prisma.products.findMany({
            where: { id: { in: productIds } },
            select: { id: true, title: true, images: true, ...(mayReadSupport ? { returnWindowDays: true } : {}) },
          })
        : [];
    const productMap = new Map(products.map((p: any) => [p.id, p]));
    const items = order.items.map((item: any) => ({
      ...pickFields(item, orderDetailItemView(audience)),
      product: productMap.has(item.productId)
        ? pickFields(productMap.get(item.productId), { id: true, title: true, images: true })
        : null,
    }));

    // Both id types (see order-log-rows.ts): the screen folds this into the state it shows.
    const orderEventRows = await readOrderLog(prisma, orderId);
    const events = orderEventRows.map(storedHeadlineEvent);
    const state = orderStateForScreen(order.stateProjection, order.stateVersion, events, order.refundedMinor ?? null);
    const { cancelledBy, cancelledRefunded, cancelledCause } = cancellationForHeadline(events);
    const orderSupport: BuyerOrderSupport = mayReadSupport
      ? await readBuyerOrderSupport(
          order, state, widestReturnWindowDays(productIds.length, products), refundCase?.decisionOutcome === "no_refund",
        ).catch((err: unknown): BuyerOrderSupport => {
          logger.warning(`buyer order support read failed for order ${orderId}: ${err instanceof Error ? err.message : String(err)}`);
          return { action: "unknown", ...EMPTY_BUYER_SUPPORT };
        })
      : { action: "none", ...EMPTY_BUYER_SUPPORT };

    // What the bank took on this order's chargeback, from the dispute row.
    //
    // The order carries the SHOP'S LOSS (`chargebackLostMinor`) and not this figure, so the buyer's
    // page cannot state what the bank took without a read of its own - and a page that printed the
    // shop's loss as though it were the bank's would be the same defect the reconciliation panel had,
    // in the opposite direction. A person's recorded figure wins over the provider's own amount,
    // because the close is the record of what was decided; the provider's amount is what the dispute
    // object said, and it is the only figure there is when no person has recorded one.
    //
    // Null when there is no dispute row or when neither figure was recorded. Null is not zero: a
    // provider event that carried no amount leaves the column absent, and "the bank took 0.00" is a
    // claim about the buyer's money that nothing here holds.
    //
    // The buyer's audience only. The admin's detail deliberately does not carry the bank's figure - the
    // reason and the amount stay on the reconciliation queue, which is where the loss is recorded - and
    // the seller's card reads the loss from the columns it already has. A read nobody's page prints is a
    // query on every detail load and a field that invites a screen to start depending on it.
    const chargebackBankMinor =
      audience === "buyer"
        ? chargebackBankMinorOf(
            await prisma.chargeback_disputes.findFirst({
              where: { orderId },
              orderBy: { openedAt: "desc" },
              select: { lostMinor: true, providerAmountMinor: true },
            }),
          )
        : null;

    // Built from the audience's fields rather than spread from the row: the
    // query above is wider than the response on purpose, and a spread would put
    // the shop id, the buyer's user id and the snapshot back on the page.
    res.status(200).json({
      success: true,
      order: {
        ...orderResponse(order, orderDetailLineView(audience)),
        // What the bank took, for the buyer's page. Absent for the other audiences rather than null on
        // them: a field that is always there but always null is a field a screen will one day read.
        ...(audience === "buyer" ? { chargebackBankMinor } : {}),
        items,
        // What state this order is in, derived from its own history. `state` is
        // null for an order with no rows in the log yet, which is a different
        // fact from a state the code does not recognise, and `stateKnown` says
        // which one the screen is looking at.
        state,
        stateKnown: Boolean(state),
        // Every audience, not only the buyer: the label is the word the other screens print for
        // this order - the buyer's list, the buyer's page, the seller's dashboard badge and the
        // admin dashboard's recent orders - and the admin's own page printed the stored column
        // instead, so one order could read two ways two files apart. The admin page cannot derive
        // this word from `state`: the label carries the refund and delivery vocabulary, which the
        // raw fold status does not.
        orderHeadline: readHeadlineForOrder(order, state, refundCase, Boolean(refundLedgerRow), { cancelledBy, cancelledRefunded, cancelledCause }, audience === "buyer" ? "buyer" : "staff"),
        // Why the cancel control cannot be used, in the route's own words, and only for the admin:
        // it is a money fact a buyer or a seller has no use for, and the cancel route is an
        // operator door. The sentence comes from the same function `cancelOrder` refuses with, so
        // the disabled control and the route cannot disagree about what "held" means - a screen
        // re-deriving the rule from `openCaseId` would be a second copy of it.
        ...(audience === "admin" ? { cancelHeldByCase: caseHoldsTheMoney(order) } : {}),
        // The second line under the admin's refund word: the provider answered and refused, and
        // the row has not been settled since. The same module and the same condition the admin
        // orders list uses, so the two screens cannot say different things about one order - and
        // the condition is the module's, not a second reading of the columns here.
        ...(audience === "admin" ? { paymentCaveat: operatorRefundCaveatOf(order) } : {}),
        // The word above that line, for the same row. A refusal is written as `manual` plus the
        // stamp, so the column answers "Refund by hand" for a refund the provider refused - while
        // the admin orders list already answers "Refund blocked" for the same order, because its
        // pill is chosen by the reader that folds the two facts. One order read two ways on two
        // screens is the defect; this sends the derived answer so the detail prints what the list
        // prints, and the page's own reader turns it into the word.
        //
        // From `providerRefusedRefund` rather than from `refundStatusOf`, and the difference is
        // deliberate: that reader's null arms - cash on delivery, and a case that refused the
        // refund - are rules about what a BUYER may be told, and an operator still has to see the
        // row's own status. Only the refusal answer changes here; every other row sends the column.
        ...(audience === "admin"
          ? { refundStatus: providerRefusedRefund(order) ? "manual_refused" : order.refundStatus }
          : {}),
        // The refunds the provider answered and this order refused to record, for the admin. No
        // column says so, so the screen that answers "what happened to this order" reads the log.
        // Facts, not a sentence: the words belong to the page, the same way the case lines' do.
        ...(audience === "admin" ? { refundRecordRefusals: refundRecordRefusalsOf(orderEventRows) } : {}),
        ...(audience === "buyer" ? { orderSupport } : {}),
        // The date the shop is paid, for the sentence that used to say "on our usual schedule".
        ...(audience === "buyer" ? { shopPaidAt } : {}),
        cancelledBy,
        // The seller's page is the only one whose sentence branches on the money, so the field
        // stays out of the other two audiences' payloads rather than widening them.
        // Both pages that read the cause also read the money: the seller's line and the buyer's
        // sentence both have to say what happened to a refund that did not land, and a page that
        // can see the cause but not the money would promise a refund the event contradicts.
        ...(audience === "buyer" || audience === "seller" ? { cancelledRefunded } : {}),
        // The cause, for the two pages that choose a sentence from it: the seller's line and the
        // buyer's status sentence. The admin reads the order's state and its case log instead.
        ...(audience === "buyer" || audience === "seller" ? { cancelledCause } : {}),
        // Whether this order can be closed as cash that never came, and why not when it cannot.
        // The seller's screen draws the button from it and the admin's reads the same answer; the
        // buyer has no door, so the field stays off that payload rather than inviting one.
        ...(audience === "buyer" ? {} : { uncollectedCodClose: uncollectedCodCloseAnswer(order) }),
        // The delivery charge as copied onto the order at checkout, for the two screens that
        // describe what is collected: the seller's row, where the courier's cash is described, and
        // the buyer's pay-on-delivery figure. Read from the order's own column and never from the
        // zone table - the figure a buyer is asked for has to be the one they were charged, not the
        // zone's price today.
        shippingFeeMinor: (order as any).shippingFeeMinor ?? null,
        shippingAddress: finalShippingAddress,
        couponCode: coupon
          ? pickFields(coupon, audience === "admin" ? ORDER_ADMIN_COUPON_VIEW : ORDER_COUPON_VIEW)
          : null,
        // The code string the order itself holds. Row 1355 needed it on the admin screen so a
        // code whose row no longer exists can still be named; row 1357 needs it on every screen,
        // because it is the only coupon fact that is true of the sale - the row's terms are the
        // code's terms today, which is not the same thing once a seller edits them.
        couponCodeUsed: order.couponCode ?? null,
        // Row 1357: the terms as they were, for the surfaces that state them. Null on every order
        // placed before the snapshot existed, and null means "not recorded" - never a reason to
        // read `couponCode`, which is the code's terms TODAY and travels to every audience.
        couponTerms: (order as any).couponSnapshot ?? null,
        // Beside the three refund states rather than a fourth: `refundStatusOf`
        // maps an unknown status to null, so a new value there would render
        // nothing - the bug this row is about. The method says how the money went
        // back; a failed case says the automatic refund did not happen.
        ...(audience === "buyer"
          ? {
              // Row 1184. The buyer's page promised that an order waiting on a declined
              // payment closes on its own, and that stopped being true the moment a case
              // kept the order's money: the abandonment sweep excludes a stamped order from
              // its page filter and from its claim, so nothing automatic closes it. The page
              // cannot see the stamp - it is operator vocabulary, and it is not in this
              // response - so it is told the one fact it needs, in the buyer's terms.
              underReview: Boolean(order.needsReconciliationAt),
              // Which of the refund sweep's three guards has stopped this row being asked
              // again, or null while it is still being asked. The page prints the retry
              // sentence on an unverified row, and that sentence is false the moment one
              // of the guards lands: the sweep skips the row and nobody asks the provider
              // again. The guards are columns the fold never sees, so the page cannot
              // derive this and is told it, from the one module the guards are named in.
              refundSweepStopped: refundSweepStoppedBy(order),
              refundMethod: refundLedgerRow ? "cash" : "card",
              refundFailed: stateOf(refundCase?.refundStatus) === "failed" || providerRefusalOf(order) !== null,
              // The decision this order's case reached, when it reached one. Null
              // for an order with no case and for a case still open, so the page
              // can tell "no decision" from "decided, and the answer was no".
              caseDecision: refundCase?.decisionOutcome
                ? {
                    outcome: refundCase.decisionOutcome,
                    decidedAt: refundCase.decidedAt ?? null,
                    // Why, when the decision recorded a reason. The page appends
                    // the clause for it and reads its plain sentence otherwise, so
                    // a null here is a fact, not a gap to be filled in.
                    reasonCode: refundCase.reasonCode ?? null,
                  }
                : null,
            }
          : {}),
        ...(audience === "admin" ? { user: pickAdminDetailBuyer(adminBuyer) } : {}),
        // The case's own refund state, admin only, because the admin header has to say
        // where its evidence is: an order refunded through a case carries no refund
        // status of its own, so without this the header reads as an untouched order.
        // Null when there is no case and null when the case could not be read - the
        // card falls back to the order's own row either way and says nothing about a
        // case, which is the only claim it can support.
        ...(audience === "admin" ? { refundCaseStatus: refundCase?.refundStatus ?? null } : {}),
        // Whether a person paid it, from the ledger, beside the state that cannot say so. Sent only
        // when the lookup answered: the card prints a third word for an unanswered read, so a missing
        // key is a fact the screen can use rather than a gap it has to guess across.
        ...(audience === "admin" && typeof refundCaseHandPayout === "boolean"
          ? { handPayoutRecorded: refundCaseHandPayout }
          : {}),
        ...(audience === "seller" ? { refundCaseCloseReason: caseRefundCloseReasonOf(sellerRefundCase) } : {}),
        // The shop's name, beside the buyer's, for the same reason: the page has to say
        // whose order this is. Picked through ORDER_ADMIN_SHOP_VIEW, the view the admin
        // order list reads at orderAdminShopSelect, so the list and the detail cannot
        // disagree about what a shop row carries. The reconciliation queue's own reads
        // write the same two fields out as a literal; that they agree today is not this
        // view's doing, and unifying them is a separate change.
        ...(audience === "admin"
          ? { shop: order.shop ? pickFields(order.shop, ORDER_ADMIN_SHOP_VIEW) : null }
          : {}),
      },
    });
  } catch (error) {
    return next(error);
  }
};

// update order status
/**
 * The delivery ladder, in the order a parcel climbs it.
 *
 * Module scope because two writers read it now: the forward step and the admin reversal. Two
 * copies would let one of them accept a step the other refuses, which is the shape of a control
 * that offers a move the route then rejects.
 */
const DELIVERY_STEP_LADDER = [
  "Ordered",
  "Packed",
  "Shipped",
  "Out for Delivery",
  "Delivered",
];

export const updateDeliveryStatus = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = pathParam(req, "orderId");
    const { deliveryStatus, estimatedDeliveryAt: promisedAtInput } = req.body;

    if (!orderId || !deliveryStatus) {
      return sendApiError(res, 400, MONEY_REFUSALS.deliveryStepNotIdentified);
    }

    const isValidObjectId = /^[0-9a-fA-F]{24}$/.test(orderId);

    if (!isValidObjectId) {
      return next(new NotFoundError("Invalid order ID format"));
    }
    const allowedStatuses = [
      "Ordered",
      "Packed",
      "Shipped",
      "Out for Delivery",
      "Delivered",
    ];
    if (!allowedStatuses.includes(deliveryStatus)) {
      return next(new ValidationError("Invalid delivery status."));
    }

    // An admin moves any shop's order; a seller only their own. The admin used
    // to get "Access Denied ! You are not a seller." from this route, so the
    // admin order screen had no working status control at all.
    const asAdmin = req.role === "admin";
    let existingOrder;

    if (asAdmin) {
      existingOrder = await prisma.orders.findUnique({ where: { id: orderId } });
      if (!existingOrder) {
        return next(new NotFoundError("Order not found!"));
      }
    } else {
      const shop = await prisma.shops.findUnique({
        where: { sellerId: req.seller.id },
        select: { id: true },
      });

      if (!shop) {
        return next(new NotFoundError(MONEY_REFUSALS.noShopOnCancel));
      }

      existingOrder = await prisma.orders.findFirst({
        where: {
          id: orderId,
          shopId: shop.id,
        },
      });

      if (!existingOrder) {
        const orderExists = await prisma.orders.findUnique({
          where: { id: orderId },
          select: { id: true },
        });
        if (orderExists) {
          return res.status(403).json({ message: MONEY_REFUSALS.orderNotFromThisShopAction });
        }
        return next(new NotFoundError("Order not found!"));
      }
    }

    // The step and the payment this order is actually at, from its log's head rather than from the
    // columns. The columns can be behind the log - that is what the heal in the writer exists for -
    // and a gate that reads them refuses every delivery step on exactly the rows the heal was built
    // for, while permitting an out-of-order append on a row the log has already moved past. The
    // screen a person is looking at prints the fold, so the gate reads the same answer rather than a
    // second one that can disagree with it. The heal stays in the writer: a permission check answers,
    // it does not write.
    const headEvents = (await readOrderLog(prisma, orderId)).map(storedHeadlineEvent);
    const headState = orderStateForScreen(
      (existingOrder as any).stateProjection,
      (existingOrder as any).stateVersion,
      headEvents,
      (existingOrder as any).refundedMinor ?? null,
    );
    const headStatus = headState?.status ?? existingOrder.status;
    const headDeliveryStatus = headState?.deliveryStatus ?? existingOrder.deliveryStatus ?? "Ordered";

    // A cancelled order stays cancelled (it may already be refunded). Two arms, and they cover two
    // different shapes on purpose. The columns are asked directly because a row written before the
    // log carried the fact can hold `Cancelled` with no event that says so, and that row must still
    // be refused. The head is asked through `wasCancelled` rather than through the projected
    // `deliveryStatus`: that column is the parcel's last real step now - the cancel writer stopped
    // writing it - so comparing it was asking the projection a question it no longer answers, while
    // `wasCancelled` is the fact only the fold holds.
    if (
      existingOrder.status === "Cancelled" ||
      existingOrder.deliveryStatus === "Cancelled" ||
      headStatus === "Cancelled" ||
      cancelledInLogRefusesCancel(headState)
    ) {
      return next(new ValidationError("This order was cancelled."));
    }

    // Unpaid goods never ship. A card order is Paid the moment the webhook
    // completes it; a seller who could ship a pending_payment order would end
    // up with a Paid+Delivered order for goods never sent once the webhook
    // landed. Cash on delivery is the exception: it is Pending BY DESIGN
    // until the buyer pays at the door and confirms receipt. A refund or a
    // chargeback in any state also blocks shipping, cash order or not: the
    // money is gone, going, or being pulled back by a bank, so the goods must
    // not move. The cash test is the shared helper, not the label: a legacy row
    // that says "COD" is still a cash order.
    const isCod = isCashOnDeliveryOrder(existingOrder.paymentMethod);
    const refundHolds = existingOrder.refundStatus != null;
    // The dispute half of the sentence below, finally read. The column alone is blind in the window
    // between a dispute decision committing and the order's own write landing, and that window is a
    // parcel going out of the door. Asked only when the column does not already refuse, so the
    // ordinary step costs no extra query.
    const disputeHolds = refundHolds ? false : await orderHasLiveDispute(prisma, existingOrder.id);
    const moneyHolds = refundHolds || disputeHolds;
    if (
      deliveryStatus !== "Ordered" &&
      (moneyHolds || (!isCod && headStatus !== "Paid"))
    ) {
      return next(
        new ValidationError(
          moneyHolds
            ? "This order is being refunded or is under a payment dispute, so it cannot be shipped."
            : "This order has not been paid yet, or its payment was refunded. It cannot be shipped until payment is confirmed.",
        ),
      );
    }

    // Delivery is a one-way street: each step follows the last, never
    // backwards and never a repeat. Regressing Delivered to Ordered used to
    // re-open cancellation on goods already out the door.
    const statusOrder = DELIVERY_STEP_LADDER;
    // The step the log's head names, not the column: on a row whose column is behind, the column
    // would accept a step the log has already passed and refuse one that is next.
    const currentIndex = statusOrder.indexOf(headDeliveryStatus);
    const nextIndex = statusOrder.indexOf(deliveryStatus);
    // deliveryStatus is a free string in the schema, so a legacy or hand-written
    // value indexes to -1. Such an order can still move to the first step - it is
    // recovered, not stranded - and the refusal below names the value it read
    // instead of calling the order "undefined".
    const currentStep = currentIndex === -1 ? null : statusOrder[currentIndex];
    const nextStep =
      currentIndex + 1 < statusOrder.length ? statusOrder[currentIndex + 1] : null;
    if (nextIndex <= currentIndex) {
      return next(
        new ValidationError(
          `Cannot move an order from ${currentStep ?? headDeliveryStatus} back to ${deliveryStatus}.`,
        ),
      );
    }
    // One step at a time. Any forward jump used to be allowed, so a seller could
    // take an order from Ordered straight to Delivered in a single call with no
    // shipment and no handover recorded - and for a card order the money is
    // already in the seller's Stripe account by then, with Delivered ending the
    // buyer's window to dispute it.
    if (nextIndex > currentIndex + 1) {
      return next(
        new ValidationError(
          currentStep === null
            ? `This order's delivery status (${headDeliveryStatus}) is not a step this control knows, so the only step it can take is ${statusOrder[0]}.`
            : `Delivery moves one step at a time: this order is ${currentStep}, so the next step is ${nextStep}, not ${deliveryStatus}.`,
        ),
      );
    }

    // Shipping makes a promise: the date the buyer is told to expect the parcel.
    // The seller names it when they ship, and with no date from them it is seven
    // days from this moment. Nothing wrote this column before, so the buyer was
    // never told a date and a not-received case had nothing to count from but
    // the moment the buyer asked.
    const isShipped = deliveryStatus === "Shipped";
    const shippedAt = new Date();
    let promisedAt: Date | null = null;
    let promisedSource: string | null = null;
    if (isShipped) {
      // A date is REQUIRED here, and it used to be optional. With no date from the seller the route
      // wrote the platform's own seven days and showed it to the buyer as "Estimated delivery",
      // which the column's contract forbids: a platform constant must never read as the seller's
      // promise. It was worse than a mislabel - that manufactured date also dated the seller's
      // release, so the platform promised on the seller's behalf and then moved the buyer's money
      // on a promise nobody made. So the seller names the date, and there is no fallback to name it
      // for them.
      const hasInput =
        promisedAtInput !== undefined && promisedAtInput !== null && promisedAtInput !== "";
      if (!hasInput) {
        return next(
          new ValidationError("Choose the date the buyer should expect the parcel before shipping."),
        );
      }
      const given = promiseDateAtMidday(promisedAtInput);
      if (!given) {
        return next(new ValidationError("The estimated delivery date is not a date we can read."));
      }
      // Refused here, where the promise is made: the date is also the day a
      // not-received case unlocks, so a date years out is a lock on the buyer's
      // case rather than a promise about the parcel. Compared by day, so picking
      // today is not "already passed" just because it is evening.
      const refusal = promiseDateRefusal({ given, shippedAt });
      if (refusal) return next(new ValidationError(refusal));
      // And a second, tighter refusal: the release clock is capped at fourteen days from the
      // shipment, so a date beyond it is a promise the buyer's money will not honour. Refusing it
      // on the screen that sets it is what keeps the seller from saving a promise the clock will
      // silently shorten - the clamp in `releaseAtFor` is the belt for a row that already carries
      // one, not the rule. This also tightens the not-received window for a new order: a promise
      // can no longer be sixty days out, so the case can unlock sooner than it used to.
      const moneyLimit = new Date(shippedAt.getTime() + TRUST_DECLARED_DATE_CAP_DAYS * 24 * 60 * 60 * 1000);
      if (utcDayStart(given) > utcDayStart(moneyLimit)) {
        return next(
          new ValidationError(
            `An estimated delivery date more than ${TRUST_DECLARED_DATE_CAP_DAYS} days from shipment is not one the buyer's money can wait on. Choose a date within ${TRUST_DECLARED_DATE_CAP_DAYS} days.`,
          ),
        );
      }
      promisedAt = given;
      // The column's own contract (schema.prisma:568-573): a platform constant
      // must never read to a buyer as the seller's promise. A date an admin
      // supplied is neither: the admin screen moves any shop's order, so
      // recording their date as the seller's would attribute a promise the
      // seller never made to them.
      promisedSource = asAdmin ? "admin_override" : "seller";
    }

    // Delivery no longer marks a cash-on-delivery order paid: the buyer
    // confirms receipt (or the lifecycle job auto-confirms after 7 days), so a
    // seller cannot turn an undelivered order into money by flipping a status.
    // deliveredAt starts that clock for every payment method.
    const isDelivered = deliveryStatus === "Delivered";

    // Only write when the order is still what we just read: the same status, the
    // same delivery step, and no refund or chargeback. A cancel that lands in
    // between, or a second seller (or the admin) moving the step at the same
    // time, must not be overwritten - two concurrent updates used to let
    // Delivered go back to a lower step, and a refund that lands here used to
    // ship the goods anyway.
    const unchanged: any[] = [
      existingOrder.deliveryStatus
        ? { deliveryStatus: existingOrder.deliveryStatus }
        : unset("deliveryStatus"),
      unset("refundStatus"),
    ];
    const claimed = await withOrderEvent(
      prisma,
      {
        orderId,
        kind: deliveryStepEventKind(deliveryStatus),
        actorType: asAdmin ? "admin" : "seller",
        actorId: asAdmin ? req.user?.id ?? null : req.seller?.id ?? null,
        // The step it moved from: a step can only be taken once, so this is what
        // makes a retried click the same fact rather than a second one.
        discriminator: `from:${existingOrder.deliveryStatus ?? "none"}`,
        position: "rowVersion",
        data: {
          from: existingOrder.deliveryStatus ?? null,
          estimatedDeliveryAt: promisedAt ? promisedAt.toISOString() : null,
          estimatedDeliverySource: promisedSource,
        },
      },
      {
      where: { id: orderId, status: existingOrder.status, AND: unchanged },
      data: {
        deliveryStatus,
        ...(isDelivered ? { deliveredAt: new Date() } : {}),
        // Written with the step, in the same claim, so a ship that lands is a
        // ship the buyer can see a date for. estimatedDeliverySource says whether
        // the seller made the promise or we made it for them.
        // The estimate is what the buyer reads and later steps may rewrite; the declared date and
        // the shipment are frozen here, in the same claim, because they are what the release clock
        // counts from. Writing them apart would let a landed ship have a buyer-facing date and no
        // money clock, which is the state the repair pass exists to find.
        ...(isShipped
          ? {
              estimatedDeliveryAt: promisedAt,
              estimatedDeliverySource: promisedSource,
              deliveryDeclaredAt: promisedAt,
              shippedAt,
            }
          : {}),
        updatedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      return sendApiError(res, 409, "The order changed. Reload and try again.");
    }

    // Tell the buyer at every step, whatever they paid with. A card buyer used
    // to hear nothing after checkout: no packed, no shipped, no delivered.
    // A COD order marked Delivered also starts the 7-day auto-confirm, so its
    // message asks for the receipt confirmation that clock is counting on.
    const confirmReceiptAsk = isDelivered && isCod && existingOrder.status === "Pending";
    // The buyer hears the promise when it is made, not only if they open the
    // order afterwards.
    const promiseLine =
      isShipped && promisedAt
        ? // The promise is an instant, and a day is only true in a zone: one instant must not print
          // as two days. This used to pin UTC and say "one date for everyone", which rounded the
          // day down for the people reading it - a promise of 22:30Z is already 01:00 the next day
          // in Cairo, so an Egyptian buyer was told a day it could not arrive on. Both sides of
          // this marketplace read the day in Cairo, and formatDay is the same reader every other
          // day on the site goes through.
          ` Estimated delivery: ${formatDay(promisedAt)}.`
        : "";
    try {
      await prisma.notifications.create({
        data: {
          title: isDelivered
            ? "Your order was marked as delivered"
            : `Your order is now ${deliveryStatus}`,
          message: confirmReceiptAsk
            ? `Order ${orderId} was marked as delivered. Please confirm you received it, or report a problem - if we do not hear from you, it will be marked as received automatically in 7 days.`
            : isDelivered
              ? `Order ${orderId} was marked as delivered. If something is wrong with it, open the order and report a problem.`
              : `Order ${orderId} is now ${deliveryStatus}.${promiseLine}`,
          creatorId: asAdmin ? req.user.id : req.seller.id,
          receiverId: existingOrder.userId,
          redirect_link: `/order/${orderId}`,
        },
      });
    } catch (notifyError) {
      logger.error(`Delivery notification failed for order ${orderId}: ${(notifyError as Error)?.message}`);
    }

    // The delivery is what starts a seller's money on its way into the wallet: a
    // delivered order earns a ledger row dated by the seller's release delay. It
    // is written here, after the claim, and it may not fail the response - the
    // delivery happened, and a row that could not be written is the reconcile
    // pass's repair rather than a reason to tell the seller their update failed.
    if (isDelivered) {
      await syncSellerLedgerQuietly(orderId, logger);
    }

    const updatedOrder = await prisma.orders.findUnique({ where: { id: orderId } });

    return res.status(200).json({
      success: true,
      message: "Delivery status updated successfully.",
      order: updatedOrder,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Run a transactional write, once more if the first attempt lost a write conflict.
 *
 * The reversal bumps the shop's wallet lock, which is what makes it conflict with a payout
 * committing beside it - so the conflict is expected rather than exceptional, and the second
 * attempt re-reads the order it claims. Bounded at one retry, the same bound `withOrderEvent`
 * uses: a third attempt would be guessing that the first two lost for different reasons.
 */
const runWithWriteConflictRetry = async <T>(run: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 1 || !isWriteConflict(error)) throw error;
    }
  }
};

/**
 * Undo one delivery step, as an admin, with a reason.
 *
 * The forward route refuses to go backwards on purpose - a regression of Delivered used to
 * re-open cancellation on goods already out the door - and that left a mis-click with no
 * correction at all: the parcel never arrived, the order says it did, and the seller's release
 * clock is counting from a delivery that did not happen.
 *
 * So this is not the forward route with the guard removed. It is a separate fact with its own
 * rules:
 *
 *   - one step at a time, so a single call cannot take a delivered order back to Ordered and
 *     erase the steps in between;
 *   - a reason, required, because the row is a person's correction and the log has to say why;
 *   - refused when money is attached to the delivery. A refund on the order, or a seller's
 *     earning that is already available to withdraw, means the delivery has been acted on as
 *     money - walking the step back would leave a released credit behind a parcel that "never
 *     arrived", so it refuses and says which of the two it found.
 *
 * What it does to the clock is the point: the release date is derived from `deliveredAt` and
 * `deliveryConfirmedAt`, so both are cleared with the step, and the seller's earning row for
 * this order is removed in the same transaction. The next Delivered writes them again, dated
 * from that moment - the clock re-arms rather than continuing from the delivery being undone.
 */
export const reverseDeliveryStep = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = pathParam(req, "orderId");
    const reason =
      typeof (req.body ?? {}).reason === "string" ? String(req.body.reason).trim() : "";
    if (!reason) {
      return next(
        new ValidationError(
          "Say why this delivery step is being reversed. The reason is recorded on the order."
        )
      );
    }
    if (reason.length > 500) {
      return next(new ValidationError("Keep the reason under 500 characters."));
    }

    const order = (await prisma.orders.findUnique({ where: { id: orderId } })) as any;
    if (!order) return next(new ValidationError("Order not found."));
    // The same two arms the ship route keeps, for the same two shapes. The columns answer for a row
    // written before the log carried the cancellation; the fold answers for a row whose log ended it
    // and whose columns never caught up, which is the row this route would otherwise walk a step
    // back on - a correction to a delivery on an order the log says no longer has one.
    const reverseHead = orderStateForScreen(
      (order as any).stateProjection,
      (order as any).stateVersion,
      (await readOrderLog(prisma, orderId)).map(storedHeadlineEvent),
      (order as any).refundedMinor ?? null,
    );
    if (
      order.status === "Cancelled" ||
      order.deliveryStatus === "Cancelled" ||
      cancelledInLogRefusesCancel(reverseHead)
    ) {
      return next(
        new ValidationError("This order was cancelled, so there is no delivery step to reverse.")
      );
    }

    const current = order.deliveryStatus ?? "Ordered";
    const index = DELIVERY_STEP_LADDER.indexOf(current);
    if (index === -1) {
      return next(
        new ValidationError(
          `This order's delivery status (${current}) is not a step this control knows, so there is nothing to reverse.`
        )
      );
    }
    if (index === 0) {
      return next(
        new ValidationError("This order is at its first delivery step, so there is nothing to reverse.")
      );
    }
    const from = DELIVERY_STEP_LADDER[index];
    const to = DELIVERY_STEP_LADDER[index - 1];

    // Money attached to the delivery refuses the reversal, and the two reasons are said
    // separately because the person acting has two different jobs to do about them.
    const refundedMinor = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
    // The same second fact the shipping guard reads, for the same reason: a dispute decision that has
    // committed while the order's own write has not leaves the column null over money the bank is
    // taking back.
    const disputeHolds = await orderHasLiveDispute(prisma, orderId);
    if (order.refundStatus != null || refundedMinor > 0 || disputeHolds) {
      return next(
        new ValidationError(
          disputeHolds
            ? "This order is under a payment dispute, so its delivery cannot be walked back. Clear the dispute first."
            : "This order has a refund on it, so its delivery cannot be walked back. Clear or settle the refund first."
        )
      );
    }
    const earning = (await prisma.ledger_entries.findFirst({
      where: { orderId, idempotencyKey: earningKeyOf(orderId) },
      select: { availableAt: true, amountMinor: true },
    })) as { availableAt?: Date | null; amountMinor?: number } | null;
    const earningAvailableAt = earning?.availableAt ? new Date(earning.availableAt) : null;
    if (earningAvailableAt && earningAvailableAt.getTime() <= Date.now()) {
      return next(
        new ValidationError(
          "The seller's money for this delivery has already been released to them, so the delivery cannot be walked back. Settle the money first."
        )
      );
    }

    // The reversal moves money in the shop's wallet, so it needs the shop to take the barrier on.
    // An order with no shop is refused rather than run without one: a money movement that
    // silently skips its lock is worse than one that fails, and the order is a data defect a
    // person has to fix either way.
    if (!order.shopId) return next(new ValidationError(MONEY_REFUSALS.orderNamesNoShop));

    const leavingDelivered = from === "Delivered";
    // The reversal is a money movement on the shop, so it takes the same barrier every other
    // transactional money write takes (seller-ledger-write.ts:396, withdrawal-decide.ts:224):
    // a payout reads the shop's balance inside its own transaction, and the earning row this
    // reversal removes is part of that balance. Mongo conflicts write-write only, so without a
    // common document the two commit independently and the seller is paid money this reversal
    // took out of the balance. Taken first inside the transaction, so a payout that bumps after
    // us conflicts with us rather than committing beside us.
    const claimed = await runWithWriteConflictRetry(async () => prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await bumpWalletLock(tx, String(order.shopId));
      const claim = await recordOrderEvent(
        tx,
        {
          orderId,
          kind: "delivery_reverted",
          actorType: "admin",
          actorId: req.user?.id ?? null,
          // The step it moved from, so a retried click is the same fact rather than a second
          // reversal of a step that already moved.
          discriminator: `from:${current}`,
          position: "rowVersion",
          // `deliveryStatus` is the field the fold reads for this event (order-state.ts, the
          // `delivery_reverted` arm): `from`/`to` are the log's own words for the pair, and a fold
          // that had to translate them would be a second vocabulary for one fact. Without it the
          // revert decided nothing and the log's head stayed on the step it went back from, which
          // is what a reader of the head - the delivery gate - then answered.
          data: { from, to, reason, deliveryStatus: to },
        },
        {
          where: {
            id: orderId,
            status: order.status,
            AND: [{ deliveryStatus: current }, unset("refundStatus")],
          },
          data: {
            deliveryStatus: to,
            // The clock, undone with the step. Both dates are what `releaseAtOf` dates the
            // seller's money from, so leaving either behind keeps a release running on a
            // delivery that did not happen.
            ...(leavingDelivered ? { deliveredAt: null, deliveryConfirmedAt: null } : {}),
            updatedAt: new Date(),
          },
        }
      );
      if (claim.count !== 1) return claim;
      if (leavingDelivered) {
        // The earning row carries the release date the wallet reads, and the sync only ever
        // adds it - an order that stops being delivered writes nothing. Removing it in the
        // same transaction is what makes the clock re-arm: the next Delivered writes a fresh
        // row dated from that delivery, under the same key.
        //
        // Read, then delete by the id just read, and the count is checked: a delete that
        // matches nothing is the failure nobody would ever see - the key drifts, or the row
        // was removed between the two statements, and the release clock keeps counting from a
        // delivery that was undone. Zero is legitimate only when this transaction found no row
        // to remove, which is an order that never earned: cash not yet remitted, a card fee
        // never recorded, or no shop. The dates are cleared either way; that case has no
        // earning to re-date.
        // The key comes from the module that writes it (`earningKeyOf`), not from a literal: a
        // copy here would stop matching the moment the writer's key moved, and zero would then
        // read as "this order never earned" while the row survived with its old release date -
        // the drifted key this arm exists to notice.
        const earningRow = (await tx.ledger_entries.findFirst({
          where: { orderId, idempotencyKey: earningKeyOf(orderId) },
          select: { id: true },
        })) as { id: string } | null;
        if (earningRow) {
          const removed = await tx.ledger_entries.deleteMany({ where: { id: earningRow.id } });
          if (removed.count !== 1) throw new ValidationError(MONEY_REFUSALS.deliveryEarningChanged);
        }
      }
      return claim;
    }));
    if (claimed.count === 0) {
      return sendApiError(res, 409, "The order changed. Reload and try again.");
    }

    // The buyer's page shows the step, so a reversal without a word leaves them reading a
    // parcel that moved backwards with no explanation. Sent after the fact and never allowed
    // to fail the response: the correction happened whether or not the notice lands.
    try {
      await prisma.notifications.create({
        data: {
          title: "Your order's delivery status was corrected",
          // The number the buyer's own pages print, from the row this handler already read
          // (the whole order, no select), rather than the hex id: a notice that names the
          // order by the fragment only the database uses is one the buyer cannot match to
          // the page it links to. `orderReferenceOf` falls back to the fragment for a row
          // written before the numbers existed.
          message: `Order ${orderReferenceOf(order)} is now ${to}. If you have a question about it, contact support.`,
          creatorId: req.user?.id ?? null,
          receiverId: order.userId,
          redirect_link: `/order/${orderId}`,
        },
      });
    } catch (notifyError) {
      logger.error(
        `Delivery reversal notification failed for order ${orderId}: ${(notifyError as Error)?.message}`
      );
    }

    const updatedOrder = await prisma.orders.findUnique({ where: { id: orderId } });
    return res.status(200).json({
      success: true,
      message: `Delivery step reversed to ${to}.`,
      order: updatedOrder,
    });
  } catch (error) {
    return next(error);
  }
};

// The buyer confirms they received a delivered cash-on-delivery order, which
// releases the seller's money. Prepaid orders are already Paid at checkout.
export const confirmDeliveryReceived = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = pathParam(req, "orderId");
    const order = await prisma.orders.findUnique({ where: { id: orderId } });
    if (!order || order.userId !== req.user.id) {
      return next(new ValidationError("Order not found."));
    }
    // The log's head, for the same reason the seller's gate reads it: the screen prints the fold, so
    // a buyer whose parcel the log says arrived must be able to confirm it even when the column is
    // behind.
    const receivedHead = orderStateForScreen(
      (order as any).stateProjection,
      (order as any).stateVersion,
      (await readOrderLog(prisma, orderId)).map(storedHeadlineEvent),
      (order as any).refundedMinor ?? null,
    );
    const receivedDelivery = receivedHead?.deliveryStatus ?? order.deliveryStatus;
    if (receivedDelivery !== "Delivered") {
      return next(new ValidationError("This order has not been delivered yet."));
    }
    if (order.deliveryDisputedAt) {
      return next(new ValidationError("This order has a delivery problem reported, so it cannot be confirmed as received."));
    }
    // The same fact the buyer's page reads before it offers the control: no receipt recorded, not
    // cancelled, not already paid, and a cash order. This used to ask for the status word
    // "Pending" while the page had stopped asking for it, so on a delivered cash order whose
    // status column had moved past Pending the page offered the button and this answered 400 -
    // the one row the control exists for could not be confirmed at all. A client gate and a
    // server gate that answer different questions is the defect; they answer one now.
    // The method through the shared predicate, not by string equality: the page asks
    // `isCashOnDelivery(order.paymentMethod)`, and a row from an older build or a hand edit can say
    // "COD" or "Cash-on-Delivery". Asking the question a second way here is how a cash order ends up
    // answering 400 for the buyer's own control - and every other cash decision in this file,
    // including resolveDeliveryDispute directly below, already uses this predicate.
    // The gate is the two facts, not the payment method. It used to require a cash order, because
    // a cash order is the one that becomes Paid on this tap - but the confirmation is now the
    // anchor the release clock runs from, and on a card order the seller's own delivery stamp was
    // the only signal there was. So a card buyer gets the same control: the money is theirs to
    // move, and they are the one witness the seller cannot write. A cash order still needs the tap
    // for its status; a card order is already Paid and the tap records the receipt alone.
    const cashOrder = isCashOnDeliveryOrder(order.paymentMethod);
    if (order.deliveryConfirmedAt || order.status === "Cancelled") {
      return next(new ValidationError("This order does not need a receipt confirmation."));
    }

    // Claim only while no receipt is recorded, so the auto-confirm job or a second tap cannot run
    // the same transition twice. The predicate is the absence of the stamp rather than the status
    // word "Pending": the row this confirmation is for can carry any status the lifecycle has
    // moved it to, and a claim on "Pending" refused exactly those rows. It is still a claim and not
    // a plain update - the guarded write fails (count 0) the moment another writer stamps the
    // order, which is what the two racing confirmations need. What it excludes: a row already
    // stamped, and any row the gate above has already refused for its status. The stamp, the delivery
    // status, the status word and the dispute are all repeated in the claim rather than assumed from
    // the read, because the read and the claim are two statements and another writer can land between
    // them; the cash predicate and the ownership check are not, because `paymentMethod` is fixed at
    // creation and `userId` has no writer at all. `receiptConfirmClaimWhere` carries the same account.
    const claimed = await withOrderEvent(
      prisma,
      {
        orderId,
        kind: "receipt_confirmed",
        actorType: "buyer",
        actorId: req.user?.id ?? null,
        discriminator: "buyer-confirmed",
        data: { by: "buyer" },
      },
      {
        where: receiptConfirmClaimWhere(orderId, {
          // What the column held, not the step the gate accepted: the gate may accept on the log's
          // head while the column lags, and the column is the fact a reversal moves underneath this
          // write. Pinning it cannot refuse a row the gate just accepted - it is the same column at
          // the value it was read with - and it still holds on rows whose version is null.
          columnDeliveryStatus: order.deliveryStatus ?? null,
          stateVersion: typeof (order as any).stateVersion === "number" ? (order as any).stateVersion : null,
          alreadyPaid: !cashOrder,
        }),
        data: {
          // A cash order becomes Paid on this tap - the buyer's word is the fact that the money
          // was collected. A card order is already Paid, and writing the word again would be a
          // no-op that reads as a transition in the log; the receipt is the fact this writes.
          ...(cashOrder ? { status: "Paid" } : {}),
          deliveryConfirmedAt: new Date(),
          updatedAt: new Date(),
        },
      },
    );
    if (claimed.count === 0) {
      return sendApiError(res, 409, "The order changed. Reload and try again.");
    }

    // A confirmed cash order is Paid, but its money is not the seller's yet: the
    // courier holds the cash until it is remitted, so this writes no earning row.
    // The call is here anyway, because the confirmation is the moment the order
    // can first have one - and it writes nothing until the remittance exists. On a
    // card order it is the release anchor that just moved: the earning row's date is
    // recomputed from this confirmation, so the sync is what makes the tap pay - and it says
    // `reanchor`, because an earning row that already exists is only re-dated by a caller that
    // knows the anchor moved.
    await syncSellerLedgerQuietly(orderId, logger, { reanchor: true });

    return res.status(200).json({
      success: true,
      message: "Thank you! The order is marked as received.",
    });
  } catch (error) {
    return next(error);
  }
};

// An admin records the buyer's confirmation on their behalf, after speaking to them.
//
// The buyer's own tap is the anchor the release clock runs from, and the seller cannot write it.
// An admin who telephoned the buyer is the second witness the platform otherwise lacks - there is
// no carrier integration and no tracking webhook - so this is the cheap version of one. It is a
// money action on somebody else's word, so it carries the three things that make it reviewable: a
// written reason that cannot be blank, an order-log event naming the admin and the value it
// replaced, and a record the buyer sees on their own order page. A seller must not reach it: the
// route is admin-only, and this handler refuses a non-admin request of its own accord so a future
// mount without the middleware is a 403 rather than a payout.
export const recordReceiptForBuyer = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    // Defence in depth, not a duplicate of the route: this is the check that survives somebody
    // mounting the handler somewhere else, and it is the one a case can drive without a router.
    if (req.role !== "admin") {
      return sendApiError(res, 403, "Only an admin can record a buyer's receipt confirmation.");
    }
    const orderId = pathParam(req, "orderId");
    if (!/^[0-9a-fA-F]{24}$/.test(orderId)) {
      return sendApiError(res, 400, "Invalid order ID format");
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!reason) {
      // The reason is the whole accountability of this route: "an admin said so" with no sentence
      // behind it is the record a reviewer cannot review and a buyer cannot answer.
      return sendApiError(
        res,
        400,
        "Say how the buyer confirmed receipt - for example, called the buyer, confirmed receipt.",
      );
    }
    if (reason.length > 500) {
      return sendApiError(res, 400, "Keep the reason under 500 characters.");
    }

    const order = await prisma.orders.findUnique({ where: { id: orderId } });
    if (!order) return sendApiError(res, 404, "Order not found");
    const head = orderStateForScreen(
      (order as any).stateProjection,
      (order as any).stateVersion,
      (await readOrderLog(prisma, orderId)).map(storedHeadlineEvent),
      (order as any).refundedMinor ?? null,
    );
    const deliveryStatus = head?.deliveryStatus ?? order.deliveryStatus;
    if (deliveryStatus !== "Delivered") {
      return sendApiError(res, 400, "This order has not been delivered yet.");
    }
    if (order.status === "Cancelled") {
      return sendApiError(res, 400, "This order was cancelled.");
    }
    if (order.deliveryConfirmedAt) {
      return sendApiError(res, 409, "This order's receipt is already recorded.");
    }
    if (order.deliveryDisputedAt) {
      return sendApiError(
        res,
        400,
        "This order has a delivery problem open, so a receipt cannot be recorded on it.",
      );
    }

    const cashOrder = isCashOnDeliveryOrder(order.paymentMethod);
    // The previous value rides the event, not only the row: the row is overwritten by the next
    // write and the log is what a reviewer reads afterwards.
    const previousConfirmedAt = (order as any).deliveryConfirmedAt ?? null;
    const claimed = await withOrderEvent(
      prisma,
      {
        orderId,
        kind: "receipt_confirmed",
        actorType: "admin",
        actorId: req.user?.id ?? req.admin?.id ?? null,
        discriminator: "admin-recorded",
        data: { by: "admin", reason, previousConfirmedAt: previousConfirmedAt ? new Date(previousConfirmedAt).toISOString() : null },
      },
      {
        where: {
          id: orderId,
          ...(order.deliveryStatus ? { deliveryStatus: order.deliveryStatus } : unset("deliveryStatus")),
          status: { notIn: ["Cancelled"] },
          AND: [unset("deliveryConfirmedAt"), unset("deliveryDisputedAt")],
        },
        data: {
          ...(cashOrder ? { status: "Paid" } : {}),
          deliveryConfirmedAt: new Date(),
          updatedAt: new Date(),
        },
      },
    );
    if (claimed.count === 0) {
      return sendApiError(res, 409, "The order changed. Reload and try again.");
    }

    // The confirmation is the release anchor, so the earning row's date has to be recomputed now -
    // on a card order this write is what moves the money, and on a cash order it still earns
    // nothing until the remittance exists. `reanchor` is what lets the sync touch a row that is
    // already there; without it the row keeps the date it was born with.
    await syncSellerLedgerQuietly(orderId, logger, { reanchor: true });

    return res.status(200).json({
      success: true,
      message: "Receipt recorded. The buyer will see it on their order.",
      deliveryConfirmedAt: new Date().toISOString(),
    });
  } catch (error) {
    return next(error);
  }
};

// An admin closes a delivery dispute one of two ways. The seller is a party to
// the dispute, so only an admin can decide it, and the buyer cannot resolve
// their own case. "delivered" pays the seller; "cancel-refund" cancels the
// order and puts the money back in the buyer's hands.
export const resolveDeliveryDispute = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = pathParam(req, "orderId");
    const resolution = String(req.body?.resolution ?? "");
    if (resolution !== "delivered" && resolution !== "cancel-refund") {
      return sendApiError(res, 400, 'resolution must be "delivered" or "cancel-refund".');
    }

    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      include: { shop: { select: { sellerId: true } } },
    });
    if (!order) {
      return next(new ValidationError("Order not found."));
    }
    if (!order.deliveryDisputedAt) {
      return next(new ValidationError("This order has no open dispute."));
    }

    // A case that holds this order's money owns its refund. A delivery dispute
    // and a case can be open on one order at the same time, and resolving the
    // dispute as cancel-refund would refund the whole order outside the case's
    // key while the case still holds it: the case could then never be decided,
    // because its cap would see the full total already refunded, and the order
    // would stay frozen behind a case nobody can close.
    if (resolution === "cancel-refund") {
      const held = caseHoldsTheMoney(order);
      if (held) return sendApiError(res, 409, held);
      // The same question the buyer's cancel asks: does a decided case still stand against
      // this money moving? The open-case guard above cannot answer it, because the decision
      // is what clears that mark. Read here so the admin is told before the claim runs; the
      // claim asks it again on its own client.
      const standing = await standingDecisionRefusal(prisma, order.id);
      if (standing) return sendApiError(res, 409, standing.message);
      // No payout on money the bank already returned. A Paid row whose loss is recorded still
      // carries a null refundStatus, so the absence of a refund is not proof that nothing moved:
      // this door priced a full refund from that row and then called the provider, paying a second
      // time for money the buyer already had back. The buyer's cancel refuses the same row for the
      // same reason, and the sentence is the one that route writes, so the two cannot drift.
      if (chargebackLossRecorded(order)) {
        return sendApiError(res, 409, CHARGEBACK_LOSS_NO_REFUND_NOTE);
      }
    }

    const now = new Date();
    // Cancelling a delivered order for the buyer puts the goods back on sale and
    // returns the coupon, exactly like the buyer's own cancel: the units are no
    // longer sold, so leaving them out of stock loses them for good.
    const items =
      resolution === "cancel-refund"
        ? await prisma.order_items.findMany({ where: { orderId: order.id } })
        : [];
    const claimAndRestock = () =>
      prisma.$transaction(async (tx) => {
        // Asked again inside the transaction that moves the money, because a decision can land
        // between the read above and this write: the courtesy read answers the admin, and this
        // is the one that refuses.
        if (resolution === "cancel-refund" && (await standingDecisionRefusal(tx, order.id))) {
          return false;
        }
        const result = await recordOrderEvent(
          tx,
          {
            orderId,
            kind: "dispute_resolved",
            actorType: "admin",
            actorId: req.user?.id ?? null,
            discriminator: resolution,
            position: "rowVersion",
            data: { outcome: resolution === "delivered" ? "delivered" : "cancelled" },
          },
          {
          // A decided order cannot be re-cancelled here: refundStatus is written
          // by every path that refunds, so its absence is the proof that this
          // order's money has not been dealt with yet.
          where: {
            id: orderId,
            deliveryDisputedAt: { not: null },
            AND: [
              // From the same list the report route's gate and claim read, so the door that opens a
              // dispute and the door that closes it cannot ask for different things.
              ...DELIVERY_DISPUTE_UNSET_COLUMNS.map((column) => unset(column)),
              // The case hold, asked again at the write (row 1470). The read above
              // refuses a held order, and a case that opens between that read and this
              // claim took the money with it: the claim used to match, the order was
              // cancelled and refunded here under its own key, and the case refunded
              // under its own. Only the arm that refunds carries it - "delivered" moves
              // no money, so a case holding the order is not a reason to refuse it.
              ...(resolution === "cancel-refund"
                ? [
                    // The same two arms the buyer's cancel carries on the write that prices a
                    // refund, because this is that write one door over: the recorded-loss shape,
                    // so a row the bank already paid cannot be refunded again, and the two figures
                    // the cap below is priced from, pinned to what was read (cancelRefundPriceArms).
                    chargebackLossAbsentWhere(),
                    ...cancelRefundPriceArms(order),
                    noCaseHoldsTheMoney(),
                  ]
                : []),
            ],
          },
          data:
            resolution === "delivered"
              ? {
                  status: "Paid",
                  deliveryConfirmedAt: now,
                  deliveryDisputedAt: null,
                  updatedAt: now,
                }
              : {
                  status: "Cancelled",
                  // The delivery column keeps the parcel's last real step; the ending is the
                  // log's own fact (wasCancelled). See order-cancel.ts for the same change.

                  // Only an order whose money was collected owes anything, and the sibling
                  // cancel path has carried the paid test since #352 (cancelOrder, below).
                  //
                  // On this door "Paid" is not the whole of it, and the sentence that used to
                  // stand here - a cash on delivery order sits at Pending, and Pending means the
                  // cash was never collected - is true of the buyer's own cancel and false here.
                  // This route is only reachable with an open delivery dispute, and `disputeDelivery`
                  // refuses unless the parcel is Delivered and the order's status is one the dispute
                  // can be opened in - Pending or Paid, whichever the buyer paid with; the method is
                  // not part of that door. So an order at Pending with a dispute on it is one the
                  // seller delivered and the buyer never confirmed, and a card order at Paid with a
                  // dispute on it is the same fact after the provider took the money: a refund is owed
                  // on both.
                  // Whether the courier's cash reached the platform is the row's own `cashRemittedAt`,
                  // not something this comment can assume either way. The old condition skipped exactly
                  // those rows, and the buyer was told the cash refund had to be sent by hand while
                  // nothing recorded it - ORD-1003, 3,200.00 EGP, measured at 0cf2f001: status Cancelled,
                  // every refund column null, and a null status is on no queue
                  // (`REFUND_QUEUE_LISTED_STATUSES` is manual, manual_pending, unverified).
                  //
                  // The delivery test stays explicit rather than inferred from the dispute stamp: the
                  // stamp is what this route claims on, and a row whose delivery column says anything
                  // else is not a row this pass can say was paid for.
                  ...(order.status === "Paid" ||
                  (isCashOnDeliveryOrder(order.paymentMethod) && order.deliveryStatus === "Delivered")
                    ? {
                        // A cash-on-delivery dispute has no card payment to
                        // reverse: the cash is with the seller, so the refund is a
                        // manual one and is recorded as such rather than pretending
                        // a refund was issued.
                        refundStatus: isCashOnDeliveryOrder(order.paymentMethod) ? "manual" : "pending",
                        // The reason, recorded in the same write that says a person
                        // is needed: a queue row without it is a blank line where the
                        // one thing the person needs to know should be.
                        refundNote: !Number.isFinite(orderTotalMinor(order.total))
                          ? "The order's total could not be read, so the amount to hand back has to be priced by a person."
                          : isCashOnDeliveryOrder(order.paymentMethod)
                            ? // Three facts behind this note: the method, the shop's own mark that the parcel
                              // was delivered, the buyer's report of a problem - and a fourth the row carries,
                              // `cashRemittedAt`, written by `recordCashRemittance` when the courier's cash
                              // reached the platform. "The cash is with the seller" was a claim about money
                              // nothing here establishes, and "the record does not say the cash was collected"
                              // became the same overreach once that column can be set. So the note reads the
                              // column: a recorded remittance is dated, an unrecorded one says only that, and
                              // both keep the shop attribution and the instruction to check with the shop,
                              // because it is the note a person reads while deciding whether to pay out.
                              (order as any).cashRemittedAt
                                ? `Cash on delivery: the shop marked the parcel delivered and the buyer reported a problem. The courier's cash for this order was recorded on ${formatDay((order as any).cashRemittedAt)}, so check with the shop before sending this refund by hand.`
                                : "Cash on delivery: the shop marked the parcel delivered and the buyer reported a problem. The cash is not recorded as collected, so check with the shop before sending this refund by hand."
                            : "The refund was sent to the payment provider and has not settled yet.",
                        // What still has to be sent. refundedMinor is written as
                        // the whole order total by every path that commits a
                        // refund, so it cannot answer this on the rows the queue
                        // holds.
                        // Priced by this route from the row, not chosen by a person, and written
                        // beside the figure so a cap and its provenance are one statement.
                        // `Math.max(0, NaN)` is NaN, and NaN in this column reads as "nothing
                        // owed" to every consumer (`Number(x ?? 0) > 0` is false), so an order
                        // whose total could not be priced silently claimed no refund was owed.
                        // Priced, the figure and the source that proves it are written together;
                        // unpriceable, the figure is left empty and the note above says a person
                        // prices it. No source is stamped without a figure to prove, which is the
                        // invariant refund-owed-source-writes.spec.ts counts.
                        ...(Number.isFinite(orderTotalMinor(order.total))
                          ? {
                              refundOwedMinor: Math.max(0, orderTotalMinor(order.total) - Math.round(Number(order.refundedMinor ?? 0))),
                              refundOwedSource: "cap",
                            }
                          : {}),
                        // The marker this cap is measured from, from the same row the
                        // cap came from, so both figures are from one instant (row 1300).
                        refundSettledBaseMinor: Math.max(0, Math.round(Number((order as any).refundSettledMinor ?? 0))),
                      }
                    : {}),
                  deliveryDisputedAt: null,
                  updatedAt: now,
                },
        });
        if (result.count !== 1) return false;

        if (resolution === "cancel-refund") {
          for (const item of items) {
            // updateMany, not update: a hard-deleted product makes update throw
            // P2025, and restocking a product that no longer exists is a no-op.
            // totalSales only comes down while it has something to come down
            // from: an order placed before the counter existed would otherwise
            // drive it negative.
            const restored = await tx.products.updateMany({
              where: { id: item.productId, totalSales: { gte: item.quantity } },
              data: {
                stock: { increment: item.quantity },
                totalSales: { decrement: item.quantity },
              },
            });
            if (restored.count === 0) {
              await tx.products.updateMany({
                where: { id: item.productId },
                data: { stock: { increment: item.quantity } },
              });
            }
          }
          // The coupon comes back too: a cancelled order must not burn the
          // buyer's one-time code.
          if (order.couponCode) {
            // Read before the delete: the buyer's allowance gives the use back
            // with the row, and a row that is gone cannot say which code it was
            // for.
            const rows = await tx.coupon_redemptions.findMany({
              where: { orderId: order.id, userId: order.userId },
              select: { id: true, couponId: true },
            });
            // One row at a time, so the set given back is the set removed.
            // deleteMany over the whole read set answers with a count, and a
            // count cannot say which of the rows went: a row another writer
            // removed between the read and the delete would still be given back
            // below, handing the buyer an allowance the code still holds. A
            // delete by one id removes at most one row, so a call that reports a
            // row is one row this order gave back.
            const removedRows: { id: string; couponId: string }[] = [];
            for (const row of rows) {
              const gone = await tx.coupon_redemptions.deleteMany({ where: { id: row.id } });
              if (Number(gone?.count ?? 0) > 0) removedRows.push(row);
            }
            const removedCount = removedRows.length;
            if (removedCount > 0) {
              // usedCount is the number the code's usage limit reads, and
              // removedCount is how many redemption rows this call removed. They
              // disagree when one order carries more than one row for the same
              // code, which the schema allows: coupon_redemptions has no unique
              // key on (orderId, userId), so a legacy duplicate is a row the
              // counter never counted. Decrementing by the row count would then
              // take the counter below zero, where no limit stops the code being
              // used again. The guard is a floor, not a fix: the duplicate row is
              // the root cause.
              // One row, one use, each taken off the coupon row that use names,
              // by id. Not by the code text: the text can be released by a
              // delete and taken by a new row, and a decrement that went by text
              // would then pay a use back to a code this order never used.
              for (const row of removedRows) {
                const givenBack = await tx.discount_codes.updateMany({
                  where: { id: row.couponId, usedCount: { gte: 1 } },
                  data: { usedCount: { decrement: 1 } },
                });
                if (givenBack.count === 0) {
                  // The counter held less than this row, so it cannot pay back.
                  // Zero is the lowest it can honestly be. Read on the way out
                  // too: a floor that matches nothing is a counter already at
                  // zero or a code row that is gone, and both are worth saying
                  // rather than assuming.
                  const floored = await tx.discount_codes.updateMany({
                    where: { id: row.couponId, usedCount: { lt: 1 } },
                    data: { usedCount: 0 },
                  });
                  if (floored.count === 0) {
                    logger.warning(
                      `Cancelling order ${order.id}: redemption row ${row.id} for coupon ${order.couponCode} (${row.couponId}) was given back, but its counter matched nothing to floor, so it was already zero or the code row is gone.`,
                    );
                  }
                }
              }
              // The row is the coupon's record; the allowance is what the
              // per-user limit reads. Giving back one and not the other left the
              // buyer holding a code their next checkout could not use.
              for (const row of removedRows) {
                await giveBackCouponUse({
                  prisma: tx,
                  couponId: row.couponId,
                  userId: order.userId,
                  // No claim here: this give-back follows a redemption row, so
                  // the order is what says which use it is handing back.
                  claimRef: order.id,
                });
              }
            }
          }
        }
        return true;
      });

    let claimed: boolean;
    try {
      claimed = await claimAndRestock();
    } catch (e) {
      if (!isWriteConflict(e)) throw e;
      try {
        claimed = await claimAndRestock();
      } catch (e2) {
        if (!isWriteConflict(e2)) throw e2;
        claimed = false;
      }
    }
    if (!claimed) {
      return sendApiError(res, 409, "The order changed. Reload and try again.");
    }

    // A card order is refunded through the payment abstraction before anyone is
    // told a refund is on its way. The cancellation stands either way (the
    // goods are back on the shelf); what changes is what the buyer is told and
    // what is recorded, so a refund that did not happen is never reported as one.
    let refundOutcome: "refunded" | "pending" | "manual" | null = null;
    let refundMessage: string | undefined;
    // Why a person has to finish it, when the answer is `manual`. The state alone cannot say it:
    // `manual` is one boolean over six facts, and two of them - a refused send and a provider that
    // will not let its record be read - are different instructions. `processRefund` types the reason
    // and this route wrote none of it down, which is how a refused check reached the queue with the
    // status of a hand refund and no note at all.
    let refundManualReason: RefundManualReason | null = null;
    // Whether the provider was asked and answered that it will not send this refund.
    // Only that answer lets the buyer be told an automatic attempt was made and failed:
    // `no-provider` had nothing to ask and `provider-unreadable` was asked without an
    // answer, and both are the same `manual` outcome as a refusal.
    let refundRefusedByProvider = false;
    // "pending" comes from three different places: the provider accepted the
    // refund and it is settling, the provider definitely has no refund for this
    // order, or nobody can say. Only the first may be described as a refund on
    // its way, and only the second may be described as one that did not go
    // through. "Nobody can say" covers an unattributed live refund that may
    // already hold this money, and telling the seller it failed invites them to
    // pay the buyer out of pocket on top of it.
    let refundAccepted = false;
    let refundUnknown = false;
    // The provider's last reading about this order's refund, carried to the write below. It is a
    // reading and not a decision: the send's own answer says `succeeded` or `inflight`, and the arm
    // that lost the answer probes for the rest. Left null on the arms that hold a `manualReason`
    // rather than a state - a reason says why a person is needed, not what the provider holds - and
    // null reads as "nobody asked", which is the sentence this row read before the column existed.
    let refundProviderStateWritten: "succeeded" | "inflight" | "none" | "unknown" | null = null;
    // Whether the order says what the refund did. False leaves the record silent,
    // and everything told to the buyer and the seller has to read from that.
    let refundRecorded = true;
    if (resolution === "cancel-refund" && !isCashOnDeliveryOrder(order.paymentMethod)) {
      const { processRefund, refundStateAtProvider } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
      const refundOrder = {
        id: order.id,
        paymentMethod: order.paymentMethod,
        paymentIntentId: order.paymentIntentId,
        total: order.total,
      };
      try {
        const result = await processRefund(refundOrder);
        // A refund that is still pending is not a manual one: the reconcile job
        // scans "pending" and settles it, while "manual" is never looked at again.
        refundOutcome = result?.refunded ? "refunded" : result?.pending ? "pending" : "manual";
        refundAccepted = Boolean(result?.pending);
        refundMessage = result?.message;
        refundManualReason = result?.manualReason ?? null;
        // The send's own answer, in the vocabulary the column takes: the provider paid it out, or it
        // took the refund and has not paid it out yet.
        if (result?.refunded) refundProviderStateWritten = "succeeded";
        else if (result?.pending) refundProviderStateWritten = "inflight";
        // Every other result is a `manualReason`, and the reading follows whether the provider was
        // asked. The reasons that mean it was asked and gave no usable state - it could not be read
        // now or for good, or the answer could not be attributed to this order - are
        // `MANUAL_REASONS_WITHOUT_A_STATE` in `packages/utils/refund-manual-reason.ts`, the one place
        // that answers it: the sweep's `providerStateOnHandOver` reads the same table. `unknown` is what it writes for
        // them, and it is dated by the write below. The rest leave null, and null says nobody asked,
        // which is true of `provider-refused-send` (an answer about the send, not the refund's
        // state) and of `no-provider` (nobody was asked).
        else if (manualReasonHasNoState(result?.manualReason)) refundProviderStateWritten = "unknown";
      } catch (refundError) {
        logger.error(`Dispute refund failed for order ${order.id}: ${(refundError as Error)?.message}`);
        // The send's own refusal is a throw, not a result, so the `manualReason` read above never
        // sees it: `processRefund` marks the thrown error with `providerRefusal` when the provider
        // answered that it will not send this refund, and that is the arm a buyer most needs to
        // hear about. Without this line the arm the column's comment describes wrote no stamp at
        // all, so the buyer was told nothing when the attempt was refused and answered.
        const refusal = (refundError as any)?.providerRefusal;
        refundRefusedByProvider = refusal === "failed" || refusal === "cancelled";
        if (refundRefusedByProvider) {
          // A received refusal is not a lost answer, and the probe below is the instrument for a
          // lost answer. The provider answered that it will not send this refund, and a retry
          // cannot change that, so the row is a hand refund a person sends another way - not
          // `pending`, which is the sweep's retry state, and not `not-issued`, which undoes the
          // cancellation or answers 502 with nothing recorded. Nothing was paid out, so nothing is
          // written as paid: the manual row is the record, and it says why.
          refundOutcome = "manual";
          refundMessage = PROVIDER_REFUSED_SEND_NOTE;
        } else {
          // The call may have reached the provider even though no answer came back.
          // What it may have reached it with is not the same as what it paid out:
          // a pending or requires_action refund is live at the provider and can
          // still fail, so recording it as refunded closed the row with nothing
          // watching it. Only a refund the provider has actually paid out is
          // recorded as refunded; anything else stays pending, which is the status
          // the reconciliation job keeps checking and hands to a person after a day.
          let paidOut: "succeeded" | "inflight" | "none" | "unknown" = "unknown";
          try {
            paidOut = await refundStateAtProvider(refundOrder);
          } catch { /* unknown: stays pending */ }
          // The probe is this door's own reading, and it is the one the column exists for: a call that
          // may have reached the provider with no answer back. `unknown` on a throw is the honest
          // value, not a gap - nobody could read it.
          refundProviderStateWritten = paidOut;
          refundOutcome = paidOut === "succeeded" ? "refunded" : "pending";
          // "inflight" is a refund the provider took and has not paid out yet, so
          // both sides are told it is settling rather than that it failed: the
          // seller reads this too, and "it did not go through" invites them to pay
          // the buyer again out of pocket.
          refundAccepted = paidOut === "inflight";
          // Only a read that failed is unknown. "none" means the provider
          // definitely has no refund, which keeps the failed-refund wording.
          refundUnknown = paidOut === "unknown";
        }
      }
      // "pending" is not written here: a pending refund stays pending so the
      // reconciliation job keeps watching it, and only a settled or a hand
      // refund reaches this write. The note therefore has one non-manual case,
      // which is that there is nothing to explain.
      // The row is what every other reader acts on - the order page, the refund
      // queue, and a case deciding a refund of its own - so a write that did not
      // land is not a log line. The provider's answer is unchanged either way;
      // what changes is whether the order says it. A failure here means money
      // moved and the record does not say so, which is the one state where a
      // person has to write it down before anything else decides a refund on this
      // order.
      if (refundOutcome !== "pending") {
        // The figure this write refuses to record, kept outside the try so the refusal arms below
        // can still name it after the write that carried it has thrown. Null means there was no
        // figure to refuse: the arm that refuses a total it cannot price.
        let refusedAmountMinor: number | null = null;
        try {
          // The figure this write records is the order's total in minor units, and a total that
          // cannot be priced is not a figure: `refundedMinor` would hold NaN and `refundOwedMinor`
          // would be priced from it, in the columns every later decision reads as money. Refused
          // with a reason a person can act on rather than skipped - the catch below logs it,
          // `refundRecorded` stays false, and `alertAdminsRefundNotRecorded` tells a person to write
          // the refund down before anything else decides one on this order.
          const totalMinorForRecord = orderTotalMinor(order.total);
          if (!Number.isFinite(totalMinorForRecord)) {
            throw new Error(
              `its total cannot be priced (${String(order.total)}), and this write records the refunded figure from it`,
            );
          }
          refusedAmountMinor = totalMinorForRecord;
          // The state the write's own re-read found, so the refusal below can name it.
          const saw: { status: string | null } = { status: null };
          // The figure is the caller's, because the two arms write the column differently: the
          // `manual` arm sets it here, and the `refunded` arm hands the raise its own statement so
          // that the column, the marker and the movement are one write (below).
          const write = (client?: Pick<typeof prisma, "orders">, figure: number | null = totalMinorForRecord) => recordRefundOnOrder(
            orderId,
            { refundedMinor: order.refundedMinor, refundSettledMinor: (order as any).refundSettledMinor },
            ({ refundedMinor, refundSettledMinor }) => ({
              refundStatus: refundOutcome,
              // The provider's last reading, written with the status it explains. A `manual` row
              // from this door and one from the sweep now answer the same question the same way:
              // whether the provider may still send the money. Null is a reading too - it says
              // nobody asked - so both keys are always here, and the arm that holds a reason rather
              // than a reading writes nulls.
              refundProviderState: refundProviderStateWritten,
              refundProviderReadAt: refundProviderStateWritten !== null ? new Date() : null,
              // The figure, and the same omission the cancel route makes (`cancelOrder`'s record
              // builder, in this file): a row a case decision has already committed past its total
              // holds the money the provider actually paid, and restating the figure from the total
              // would cut that down - the seller's net revenue then reading higher than the money
              // that went back. Above the total there is nothing left to commit, and the status, the
              // cap and the base still land. What that means for the queue depends on the arm this
              // callback serves: `refundOutcome` is "refunded" or "manual" here, and only "manual" is
              // one of `REFUND_QUEUE_LISTED_STATUSES`, so a hand refund is still listed and a
              // refunded row's own status is not a listed one - other arms may still reach such a
              // row, and this write claims nothing about them. Refusing instead would fail a
              // delivery dispute the admin has already decided.
              // The figure this arm writes, or none when the raise below writes it: a row a case
              // decision has already committed past its total keeps that figure either way.
              ...(figure === null || refundedMinor > totalMinorForRecord ? {} : { refundedMinor: figure }),
              refundNote:
                refundOutcome === "manual"
                  ? refundMessage || "The payment provider did not send this refund."
                  : null,
              // The same fact as the note above, in the form a reader can act on: the note
              // is prose, and the buyer's failure sentence could only be chosen from a
              // case's refundStatus, so this door's refusal reached nobody. The write records
              // the attempt this door is making: a stamp means it was refused, a null means it
              // was not, and nothing here says the field is cleared elsewhere (see the column's
              // comment in prisma/schema.prisma). The kind is written in the same breath, and it is
              // a send on both arms that matter: the only refusal this route records arrives as a
              // throw from the send (`refundRefusedByProvider`), so the row says `refused_send` when
              // it was refused and null - not "left alone" - when this attempt was not, which is
              // what keeps a refusal an earlier attempt recorded from outliving this write.
              refundProviderRefusedAt: refundRefusedByProvider ? new Date() : null,
              // WHICH refusal, and the two arms this route can reach. A send it made and the provider
              // refused is `refused_send`. A provider that would not let the refund state be read -
              // `provider-unreadable-permanent`, the pre-flight `refunds.list` answering in a way
              // asking again cannot change - is `refused_check`: nothing was sent, so no stamp, and
              // the kind is the only column that records it. The sweep and the cancel door already
              // write that value for the same answer; this door wrote neither, so its row reached the
              // queue with no note and the operator with no caveat.
              refundRefusalKind: refundRefusedByProvider
                ? "refused_send"
                : refundManualReason === "provider-unreadable-permanent"
                  ? "refused_check"
                  : null,
              // Priced by this route from the row, not chosen by a person - and absent wherever the
              // figure is absent, so a row with no cap never claims a source for one. A spread rather
              // than a conditional value, so the source lands with the figure and a scan reading the
              // text sees a literal rather than an expression.
              refundOwedMinor:
                refundOutcome === "refunded"
                  ? null
                  : Math.max(0, totalMinorForRecord - refundedMinor),
              ...(refundOutcome === "refunded" ? {} : { refundOwedSource: "cap" }),
              // Written with the cap and cleared with it: a base that outlives its cap
              // prices the next cap against a figure from an older obligation (row 1300).
              // Written with the cap and cleared with it, from the same row the cap came
              // from, re-read at the write: a base read separately is a second instant
              // (row 1300), and the provider's webhook settles money on this row while
              // the refund call is in flight (row 1597).
              refundSettledBaseMinor: refundOutcome === "refunded" ? null : refundSettledMinor,
            }),
            client,
            // The movement this door makes, in the order's log.
            //
            // Row todo-01MB13CKYZ2D11DF194WNDACCY: this write raised `refundedMinor` and appended
            // only `dispute_resolved`, so the column carried money the log had never heard of. The
            // fold's `committedMinor` is what every screen reads beside the column and what a later
            // decision caps against, and on a resolved dispute it stayed behind the column by the
            // whole refund - the same shape the cancel route closed by handing its record write a
            // builder (`cancelOrder`'s `committedEvent`).
            //
            // The amount is the room this door is filling, not the order's total: the columns are
            // written from a re-read inside the writer, and `refundedMinor` may already carry money
            // a case committed. So the movement is `total - what the row already holds`, which is 0
            // on a row already at or above its total - and 0 appends nothing, because a write that
            // moved no money has no movement to record.
            //
            // The movement, and only on the arm that has no raise: `refunded` is money that went
            // back, and that money is appended by `raiseRefundedMinorToTotal` in the same
            // transaction as the column and the marker. Appending it here as well would count the
            // same money twice - the first version of this cut did exactly that, and the replay
            // compared a log that named a settlement against a marker that named none, then found
            // the same money again when the provider's own webhook raised the marker.
            //
            // `manual` is money a person still owes, so it is `refund_committed` in the `manual`
            // window and the builder is the right place for it: this write is the whole statement
            // there, and there is no marker to raise because nothing has moved.
            ({ refundedMinor }: { refundedMinor: number }) => {
              if (refundOutcome === "refunded") return undefined;
              const movedMinor = Math.max(0, totalMinorForRecord - refundedMinor);
              if (movedMinor === 0) return undefined;
              return {
                orderId,
                kind: "refund_committed",
                actorType: "admin",
                actorId: req.user?.id ?? null,
                // The resolution, and the row's own position through `position: "rowVersion"`: a
                // second dispute on this order resolved later is a second movement, and a key built
                // from the resolution alone would make it read as a retry of the first.
                discriminator: `dispute:${resolution}`,
                position: "rowVersion",
                data: { amountMinor: movedMinor, window: "manual" },
              };
            },
            saw,
          );
          // Keep the reservation until the debit replacing it commits. A local
          // failure after provider settlement leaves the order pending for reconciliation.
          const recorded = refundOutcome === "refunded"
            ? await prisma.$transaction(async (tx) => {
                // The status and the provider reading first, with no figure: the column and the log
                // are one write, and it is the raise below. In this order because the raise re-reads
                // the row inside the transaction, and its guard pins the status this statement
                // leaves - a raise first would price its movement from a row still reading `manual`.
                const result = await write(tx, null);
                if (result !== "recorded") return result;
                // The money this resolution moved, recorded the way every other settled refund is:
                // the column raised by the room this write fills, the marker raised by what the
                // money moved, and the `refund_settled` entry appended - all in one statement, so
                // the log and the column cannot disagree about it. This is the cancel route's own
                // rule (`cancelOrder`'s `committedEvent`) and the sweep's.
                const raised = await raiseRefundedMinorToTotal({
                  tx,
                  orderId,
                  totalMinor: totalMinorForRecord,
                  paymentIntentId: order.paymentIntentId ?? null,
                  guard: { refundStatus: refundOutcome },
                });
                if (!raised.ok) {
                  // Four of the five misses are benign: the money is on the row and the log names
                  // it, so something recorded it while this call was in flight. `conflict` is the
                  // one a person has to price, and it takes the door's own row-moved arm.
                  return raised.reason === "conflict" ? "moved" : "settled-elsewhere";
                }
                const ledger = await syncSellerLedgerInTransaction(orderId, tx, { refundEventId: "delivery-dispute" });
                if (ledger.dropped) throw new Error(ledger.dropped);
                return result;
              })
            : await write();
          if (recorded === "settled-elsewhere") {
            refundRecorded = false;
            logger.error(
              `Order ${order.id}: the provider answered ${refundOutcome}, but the order now records a settled refund. Nothing was written over it; a person decides which is true.`,
            );
            await recordRefusedRefundRecord({
              orderId: order.id,
              amountMinor: refusedAmountMinor,
              outcome: refundOutcome,
              reason: "settled_elsewhere",
              // The state that refused it. `settled_elsewhere` is the answer for `refunded`,
              // `disputed` and `manual_pending`, and the admin's sentence has to name which - one
              // line for all three called a queued hand payout a settled refund.
              refusedStatus: saw.status,
            });
          } else if (recorded === "moved") {
            refundRecorded = false;
            logger.error(
              `Could not record the refund status of order ${order.id}: the row moved under the write. The refund is ${refundOutcome} at the provider and the order does not say so.`,
            );
            await recordRefusedRefundRecord({
              orderId: order.id,
              amountMinor: refusedAmountMinor,
              outcome: refundOutcome,
              reason: "row_moved",
            });
          }
        } catch (recordError: any) {
          refundRecorded = false;
          logger.error(
            `Could not record the refund status of order ${order.id}: ${recordError?.message}. The refund is ${refundOutcome} at the provider and the order does not say so.`,
          );
          await recordRefusedRefundRecord({
            orderId: order.id,
            amountMinor: refusedAmountMinor,
            outcome: refundOutcome,
            reason: "write_failed",
          });
        }
      }
      // The send's answer was lost and the probe could not read the provider either. The row would
      // read `pending`, which is the sweep's retry word, and nothing would date the doubt: the
      // provider may be holding this refund, and a person reading `pending` sees a job watching a
      // refund nobody has an answer for. The state is `unverified` - the word this vocabulary
      // already has for "the provider has not said" - written together with the `refund_unverified`
      // event that starts the escalation clock, and the row is still swept, because the sweep
      // selects `unverified` as well as `pending`. Only the lost answer takes this arm: a probe that
      // answered `none` or `inflight` is an answer, and both keep the row `pending` above.
      if (refundUnknown) {
        const totalMinorForMark = orderTotalMinor(order.total);
        const unverified = refundUnverifiedTransition(
          order.id,
          "dispute-refund-unverified",
          Number.isFinite(totalMinorForMark) ? totalMinorForMark : null,
          new Date(),
        );
        const marked = await recordOrderEventIn(prisma, unverified.event, {
          // The same origin the sweep's own transition claims: a row in the machine, or the
          // owed-and-unread row with no status at all. A row that moved out of both under this
          // write keeps its status and is looked at again rather than being marked from a stale read.
          where: { id: order.id, AND: [refundableFrom("pending")] },
          data: unverified.data,
        });
        if (marked.count !== 1) {
          refundRecorded = false;
          logger.error(
            `Could not record that order ${order.id}'s refund answer was lost: the row moved under the write. The provider may have taken the refund and the order does not say so.`,
          );
        }
      }
      if (refundOutcome === "manual") {
        // The reconcile job only selects "pending", so a "manual" refund is
        // never looked at again. The buyer and the seller were just told a person
        // is settling it, and without this alert that person is never told.
        await alertAdminsRefundNeedsManual(order, refundMessage);
      }
      if (!refundRecorded) {
        await alertAdminsRefundNotRecorded(order, refundOutcome);
      }
    }

    const title = resolution === "delivered" ? "Delivery dispute closed" : "Delivery dispute: order cancelled";
    // A refund the provider accepted is on its way, not one that failed: saying
    // it "did not go through" to the buyer and the seller describes a different
    // problem and invites a second refund.
    // The words live in buyer-refund-copy, which owns the vocabulary of every
    // refund message. This site only says which state the money is in. A refund
    // whose record could not be written is its own state: nothing about it is
    // known to be true, so it must not read as refunded or as owed.
    const refundState: DisputeRefundState = isCashOnDeliveryOrder(order.paymentMethod)
      ? "cash"
      : !refundRecorded
        ? "unrecorded"
        : refundOutcome === "refunded"
          ? "refunded"
          : refundOutcome === "pending" && refundAccepted
            ? "accepted"
            : "owed";
    // One notice, two readers: the buyer reads about their own money and the
    // seller about the buyer's, so the clause is written in the voice of whoever
    // is being told.
    const cancelledLead = `Order ${orderReferenceOf(order)}: the delivery dispute was resolved for the buyer. The order is cancelled`;
    // The cash arm reads the row's own remittance record: `cashRemittedAt` is written by
    // `recordCashRemittance` when the courier's cash reached the platform, and this order is fetched
    // whole, so the field is in hand. Dated through `formatDay` for the same reason every other money
    // day in this file is: a record stamped after local midnight is a day early read in UTC.
    const disputeRefundContext = {
      cashRecordedOn: (order as any).cashRemittedAt ? formatDay((order as any).cashRemittedAt) : null,
    };
    const buyerMessage =
      resolution === "delivered"
        ? `Order ${orderReferenceOf(order)}: the delivery was confirmed, so the order is paid out to the seller and no longer on hold.`
        : // Same words the cancel path uses when it could not confirm the refund,
          // so one order reads the same way whichever path cancelled it.
          refundUnknown
          ? buyerRefundCopy.pending({ orderId: order.id, orderNumber: order.orderNumber, method: refundMethodFor(order) }).message
          : `${cancelledLead}${disputeRefundClause[refundState]("buyer", disputeRefundContext)}.`;
    // The seller does not get the buyer's promise with it: the confirmation the
    // pending message promises is sent to the buyer alone when the sweep settles
    // the refund, so the seller's line says only what is known.
    const sellerMessage = refundUnknown
      ? `Order ${orderReferenceOf(order)}: the delivery dispute was resolved for the buyer. The order is cancelled and its refund has not been confirmed with the payment provider yet.`
      : resolution === "delivered"
        ? buyerMessage
        : `${cancelledLead}${disputeRefundClause[refundState]("seller", disputeRefundContext)}.`;
    try {
      const receivers = [order.userId, order.shop?.sellerId].filter(Boolean) as string[];
      for (const receiverId of receivers) {
        await prisma.notifications.create({
          data: {
            title,
            message: receiverId === order.userId ? buyerMessage : sellerMessage,
            creatorId: req.user.id,
            receiverId,
            redirect_link: `/order/${order.id}`,
          },
        });
      }
    } catch (notifyError) {
      logger.error(`Dispute on order ${order.id} resolved but a notification failed: ${(notifyError as Error)?.message}`);
    }

    // The admin's toast carries the same sentence as the cancel path's pending
    // toast: this order's refund could not be confirmed, and we keep checking.
    return res.status(200).json({
      success: true,
      message: refundUnknown ? cancelledMessage("pending", order, "buyer", refundMethodFor(order)) : title,
      resolution,
      // What the record says, not what this run meant to write: a failed write
      // leaves the order silent about the refund, and an API answer that reports
      // one is the same lie the notices used to tell.
      ...(refundOutcome && refundRecorded ? { refundStatus: refundOutcome } : {}),
    });
  } catch (error) {
    return next(error);
  }
};

// The buyer reports a problem with a delivered order instead of confirming
// receipt. A dispute stops the 7-day auto-confirm, and an admin resolves it
// (see resolveDeliveryDispute).
export const disputeDelivery = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = pathParam(req, "orderId");
    const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 500) : null;
    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      include: { shop: { select: { sellerId: true } } },
    });
    if (!order || order.userId !== req.user.id) {
      return next(new ValidationError("Order not found."));
    }
    // The log's head, the same input the confirm route and the seller's gate read.
    const disputeHead = orderStateForScreen(
      (order as any).stateProjection,
      (order as any).stateVersion,
      (await readOrderLog(prisma, orderId)).map(storedHeadlineEvent),
      (order as any).refundedMinor ?? null,
    );
    const disputeDelivery = disputeHead?.deliveryStatus ?? order.deliveryStatus;
    if (disputeDelivery !== "Delivered") {
      return next(new ValidationError("This order has not been delivered yet."));
    }
    // The gate is the order's state, and neither the payment method nor one status word is enough
    // to say it. A delivered order is reportable while its money is still unsettled - `Pending`,
    // which is what a cash order completes into, or `Paid`, which is what a card order completes
    // into (`shared.ts:1020`: the same call writing two different facts). The method does not
    // decide it (row 2561 fixed the spelling of "cash" and left the method in the condition, which
    // kept every card order out); what the method decides is who sends the money back, and that is
    // the resolution's question (`resolveDeliveryDispute`, where the provider arm and the manual
    // arm are one `if` apart). Every other status is a row whose money has moved or whose order has
    // ended, and reporting one of those would put a second refund path on it. A row whose refund is
    // already recorded is refused too, and for a reason this door owes the buyer: the resolution's
    // claim requires `refundStatus` to be absent on both of its arms, so a dispute opened on such a
    // row can never be closed - every arm answers 409 and the banner stays up for good. The
    // predicate is the shared one, because the page asks it before it posts: a copy of this
    // condition in the page is how a card order came to be refused in the browser by a server that
    // would have taken it.
    if (!canReportDeliveryProblem(order)) {
      return next(new ValidationError("This order cannot be reported as a delivery problem."));
    }
    if (order.deliveryDisputedAt) {
      return next(new ValidationError("A delivery problem is already reported for this order."));
    }

    // The claim carries the same two statuses as the gate: a card order is `Paid`, and a claim that
    // still demanded `Pending` would refuse every one of them after the gate had let it through. It
    // carries the same unset columns too, from the same list the resolution claims on: the gate
    // refuses a row whose refund is recorded, and this is the write that would otherwise open a
    // dispute on one.
    const claimed = await prisma.orders.updateMany({
      where: {
        id: orderId,
        status: { in: DELIVERY_DISPUTE_OPEN_STATUSES },
        deliveryStatus: "Delivered",
        AND: [
          unset("deliveryDisputedAt"),
          ...DELIVERY_DISPUTE_UNSET_COLUMNS.map((column) => unset(column)),
        ],
      },
      data: {
        deliveryDisputedAt: new Date(),
        ...(note ? { deliveryDisputeNote: note } : {}),
        updatedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      return sendApiError(res, 409, "The order changed. Reload and try again.");
    }

    const title = "Delivery problem reported";
    // The hold sentence is per method, and only the cash one may promise anything about
    // auto-confirm: no card order is auto-confirmed, so that clause would describe a mechanism the
    // order does not have. The refund routing has its own copy; this line promises nothing about it.
    const message = `The buyer reported a problem with the delivery of order ${orderReferenceOf(order)}${note ? `: ${note}` : "."} ${
      isCashOnDeliveryOrder(order.paymentMethod)
        ? "The order will not be auto-confirmed while the dispute is open."
        : "The order is on hold while the dispute is open."
    }`;
    try {
      if (order.shop?.sellerId) {
        await prisma.notifications.create({
          data: { title, message, creatorId: req.user.id, receiverId: order.shop.sellerId, redirect_link: `/dashboard/orders` },
        });
      }
      const adminUser = await adminRecipient(logger);
      if (adminUser) {
        await prisma.notifications.create({
          data: { title, message, creatorId: req.user.id, receiverId: adminUser.id, redirect_link: `/dashboard/orders` },
        });
      }
    } catch (notifyError) {
      logger.error(`Dispute opened for order ${order.id} but a notification failed: ${(notifyError as Error)?.message}`);
    }

    return res.status(200).json({
      success: true,
      message:
        "We reported the delivery problem to the seller. They will be in touch, and the order will not be auto-confirmed.",
    });
  } catch (error) {
    return next(error);
  }
};

// get user orders
export const getUserOrders = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    // Newest first. A user with a very long history would otherwise load every
    // order at once, so the list is capped (default 200) and can be paged with
    // ?page= and ?limit= (up to 200).
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 200));
    // What the order list and the profile summary render, and nothing else: the
    // row used to go out whole, which put the reconciliation stamps, the refund
    // bookkeeping and the payment intent id in the buyer's browser. No list
    // screen renders line items or the address, so neither is read here; the
    // order page fetches both for the one order it shows.
    // `orders.userId` is `String @db.ObjectId` too, so a typed filter coerces the caller's hex id
    // to an ObjectId and a row written with it as a plain string can never match. A buyer with four
    // orders was shown three, and a "3 Total Orders" figure beside them that agreed with the wrong
    // list: the counter is this list's own length, so one miss took both. The raw read answers the
    // anomalous ids only and the scope below puts both arms into this one query, so the list, its
    // page and that count stay one read.
    const stringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", req.user.id);
    const orders = await prisma.orders.findMany({
      where: withBothTypeScope(
        {
          // Abandoned orders are soft-deleted by the lifecycle cron; a buyer does
          // not see them in their order history.
          isDeleted: false,
        },
        "userId",
        req.user.id,
        stringKeyedIds,
      ),
      select: { ...orderListQuerySelect("buyer"), stateProjection: true, stateVersion: true },
      orderBy: {
        createdAt: "desc",
      },
      skip: (page - 1) * limit,
      take: limit,
    });

    // A case's automatic refund can fail while the order keeps no refund status at
    // all - it still reads Paid. The detail endpoint reads the case row for that and
    // sends `refundFailed`, so the order's own page prints the sentence; the list
    // sent nothing, so the same order showed the failure on one screen and an
    // ordinary Paid row on the other. One query for the page's orders, newest case
    // row per order, rather than one query per row.
    //
    // The same read carries the decision. A case decided with no refund writes
    // nothing on the order, so the list's row cannot say it, and a stale "refunded"
    // or "manual" on that row would keep a refund label the decision already
    // refused. The newest case is the one that decides both, so one pass fills both.
    const latestCaseRefund = new Map<string, string | null>();
    const latestCaseDecision = new Map<
      string,
      { outcome: string; decidedAt: string | null; reasonCode: string | null }
    >();
    const orderIds = orders.map((order: any) => order.id);
    // The cached fold is only re-read where it cannot answer: a stale projection, or a
    // cancellation, whose actor and cause the projection does not carry. The seller's list
    // narrows the same way, and for the same reason - the log is the expensive part.
    const historyIds = orders
      .filter((order: any) => {
        const projection = order.stateProjection;
        return !projectionIsCurrent(projection, order.stateVersion) || projection.status === "Cancelled";
      })
      .map((order: any) => order.id);
    const [caseRows, eventRows, handPaidRows] = await Promise.all([
      orderIds.length
        ? readOrderCasesForOrders(prisma, orderIds, { orderId: 1, ...HEADLINE_CASE_SELECT }).then(
            (rows) => rows.sort(newestOpenedCaseFirst) as HeadlineCaseRow[],
          )
        : [],
      historyIds.length
        ? readOrderLog(prisma, historyIds)
        : [],
      orderIds.length
        ? prisma.ledger_entries.findMany({
            where: { orderId: { in: orderIds }, entryType: HEADLINE_CASH_ENTRY },
            select: { orderId: true },
          })
        : [],
    ]);
    const casesByOrder = new Map<string, HeadlineCaseRow>();
    for (const row of caseRows) {
      // Newest first, so the first row seen for an order is its latest case: the one that
      // decides the refund label and the headline alike.
      if (latestCaseRefund.has(row.orderId)) continue;
      // Normalised where the map is filled, not where it is read: this map has exactly one
      // reader below, and the detail's own flag reads the same column through the same
      // accessor. A case row whose status carries whitespace made the detail say the refund
      // failed and the list say it did not, on the same order.
      latestCaseRefund.set(row.orderId, stateOf(row.refundStatus));
      casesByOrder.set(row.orderId, row);
      if (row.decisionOutcome === "no_refund") {
        latestCaseDecision.set(row.orderId, {
          outcome: "no_refund",
          decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : null,
          reasonCode: row.reasonCode ?? null,
        });
      }
    }
    const eventsByOrder = new Map<string, StoredOrderEvent[]>();
    for (const row of eventRows) {
      const event = storedHeadlineEvent(row);
      const events = eventsByOrder.get(row.orderId);
      if (events) events.push(event);
      else eventsByOrder.set(row.orderId, [event]);
    }
    const handPaidOrders = new Set(handPaidRows.map((row) => row.orderId));

    res.status(200).json({
      success: true,
      // Picked rather than passed through: the query is already narrow, and the
      // response should be decided by the projection even if the row is wider.
      orders: orders.map((order: any) => {
        // Folded once and read twice: the headline the row prints and the stage the
        // profile strip counts. Two folds of one order is two answers, which is the defect
        // this list has already paid for once.
        const state = orderStateForScreen(order.stateProjection, order.stateVersion, eventsByOrder.get(order.id) ?? [], order.refundedMinor ?? null);
        return {
        ...orderResponse(order, orderListSelect("buyer")),
        // The same headline the order's own page prints, from the same function and the
        // same facts. The list used to re-derive a word from `status` through
        // refundWordInsteadOfPaid, so one order could read one way here and another way on
        // its own page - a contradiction the buyer sees, not a cosmetic difference. Null
        // state (a log with no rows, or a build that cannot read its kinds) answers
        // ORDER_HEADLINE_UNAVAILABLE from the same reader, so the list cannot invent a
        // second answer for it either.
        orderHeadline: readHeadlineForOrder(
          order,
          state,
          casesByOrder.get(order.id),
          handPaidOrders.has(order.id),
          cancellationForHeadline(eventsByOrder.get(order.id) ?? []),
          "buyer",
        ),
        // Which of the strip's three buckets this order belongs to, from the same fold the
        // headline reads. The strip counted the row's deliveryStatus column, so a delivered
        // order that was later refunded counted as completed and a cancelled one counted as
        // neither - two numbers that did not add up to the orders on the page.
        orderStage: orderStageOf(state, { deliveryStatus: order.deliveryStatus ?? null }),
        // Beside the refund status rather than as a fourth value of it:
        // refundStatusOf maps an unknown status to null, so a new value there
        // would render nothing, which is the bug this closes.
        refundFailed: latestCaseRefund.get(order.id) === "failed" || providerRefusalOf(order) !== null,
        // Which of the sweep's three guards has stopped this row being asked again, or
        // null while it is still being asked. The list label is the same promise the
        // detail sentence makes, so it is chosen from the same fact.
        refundSweepStopped: refundSweepStoppedBy(order),
        // Only when there is one: a row with no decision keeps the list's own
        // shape, and the absence of the key reads as "no decision" rather than as
        // a field every list row has to carry.
        ...(latestCaseDecision.has(order.id) ? { caseDecision: latestCaseDecision.get(order.id) } : {}),
        };
      }),
    });
  } catch (error) {
    return next(error);
  }
};

// get recent orders
export const getRecentOrders = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orders = await prisma.orders.findMany({
      where: { isDeleted: false },
      orderBy: { createdAt: "desc" },
      take: 10,
      // A projection, not the whole row: this used to `include`, which brought
      // every column back and then spread them into the response, so the admin
      // dashboard's recent orders carried the reconciliation stamps, the refund
      // bookkeeping and the payment intent id.
      select: {
        ...orderLineView("admin"),
        // Headline inputs are select-only: the fold needs the projection and the version it was
        // built at, and neither leaves the server.
        stateProjection: true,
        stateVersion: true,
        // The refund facts the fold prices its word from, and the reason this widget's first cut
        // was wrong without them: an order refunded by figure with no `refundStatus` - the
        // case-refund shape the buyer page and the case panel both handle - folded to no label at
        // all, so the chip printed `Unknown` on a refunded order. Measured: the same row with
        // `refundSettledMinor` returns "Partially refunded". The seller's widget selects both,
        // which is why its badge never had this hole.
        //
        // `refundProviderRefusedAt` adds no label on that shape and is here because it is the same
        // class: it is one of the facts `readHeadlineForOrder` reads for the failure sentence, and a
        // column the reader reads is selected by the read. Its kind is the same class one level
        // down: `refundProviderRefused` is `providerRefusedRefund`, which asks the kind, and this
        // widget prints the same failure sentence the admin list does - so a widget that read the
        // stamp alone would say the provider refused a refund that was only never read.
        refundSettledMinor: true,
        refundProviderRefusedAt: true,
        refundRefusalKind: true,
        user: { select: orderBuyerSelect() },
        items: { take: 1, select: orderItemView("admin") },
      },
    });

    // The badge in this widget prints the same status the admin's orders list prints, so it is
    // read the same way: from the order's log, through the one reader both screens use. It printed
    // `order.status` before, and on a row whose column was behind that badge read "Paid" on the
    // dashboard while the list one click away read "Cancelled" about the same order.
    //
    // The column is not consulted here - not as a fallback and not as a tiebreak. Where the fold
    // has no history to answer from, its own answer travels whole as `orderHeadline` and the chip
    // gets the one-word form in `statusLabel`. A fallback would leave the defect standing in
    // exactly the rows that are already broken.
    const recentOrderIds = orders.map((order) => order.id);
    const recentHistoryIds = orders
      .filter((order) => {
        const projection = (order as any).stateProjection;
        return !projectionIsCurrent(projection, (order as any).stateVersion) || projection?.status === "Cancelled";
      })
      .map((order) => order.id);
    const [recentEventRows, recentCaseRows, recentHandPaidRows] = await Promise.all([
      recentHistoryIds.length ? readOrderLog(prisma, recentHistoryIds) : [],
      recentOrderIds.length
        ? readOrderCasesForOrders(prisma, recentOrderIds, { orderId: 1, ...HEADLINE_CASE_SELECT }).then(
            (rows) => rows.sort(newestOpenedCaseFirst) as HeadlineCaseRow[],
          )
        : [],
      recentOrderIds.length
        ? prisma.ledger_entries.findMany({
            where: { orderId: { in: recentOrderIds }, entryType: HEADLINE_CASH_ENTRY },
            select: { orderId: true },
          })
        : [],
    ]);
    const recentEventsByOrder = new Map<string, StoredOrderEvent[]>();
    for (const row of recentEventRows) {
      const event = storedHeadlineEvent(row);
      const events = recentEventsByOrder.get(row.orderId);
      if (events) events.push(event);
      else recentEventsByOrder.set(row.orderId, [event]);
    }
    const recentCasesByOrder = new Map<string, HeadlineCaseRow>();
    for (const row of recentCaseRows) {
      if (!recentCasesByOrder.has(row.orderId)) recentCasesByOrder.set(row.orderId, row);
    }
    const recentHandPaid = new Set(recentHandPaidRows.map((row) => row.orderId));

    const productIds = orders
      .filter((order) => order.items.length > 0)
      .map((order) => order.items[0].productId);

    const products = await prisma.products.findMany({
      where: { id: { in: productIds } },
      select: { id: true, title: true, slug: true },
    });

    const productMap = new Map(products.map((p) => [p.id, p]));

    const ordersWithProducts = orders.map((order: any) => {
      const events = recentEventsByOrder.get(order.id) ?? [];
      const orderHeadline = readHeadlineForOrder(
        order,
        orderStateForScreen(order.stateProjection, order.stateVersion, events, order.refundedMinor ?? null),
        recentCasesByOrder.get(order.id),
        recentHandPaid.has(order.id),
        cancellationForHeadline(events),
      );
      return {
        ...orderResponse(order, orderLineView("admin")),
        // The fold, whole, for the surfaces with room for its sentence.
        orderHeadline,
        // And the one word the chip prints. `Unknown` in exactly one case: the headline IS the
        // unavailable pair, whose label is a sentence. Keyed on that pair and nothing else - not
        // on `state` being null, which is also true of an ordinary row whose refund facts still
        // produce a real headline.
        statusLabel: orderHeadline.label === ORDER_HEADLINE_UNAVAILABLE.label ? "Unknown" : orderHeadline.label,
        user: pickBuyer(order.user),
        items: order.items.map((item: any, index: number) => {
          const view = pickFields(item, orderItemView("admin"));
          return index === 0 ? { ...view, product: productMap.get(item.productId) ?? null } : view;
        }),
      };
    });

    res.json({ success: true, orders: ordersWithProducts });
  } catch (error) {
    return next(error);
  }
};

// get admin orders
// A search longer than this is not a search, it is a paste. The cap also keeps
// the regex short.
const MAX_ORDER_SEARCH = 80;

// The refund facts the admin orders list needs to print the payment column.
//
// The column printed the row's `status`, and nothing moves that column off "Paid" when money
// goes back: `processRefund` writes the refund columns and leaves the status where the webhook
// put it. So a fully refunded order read "Paid" in the one column an operator scans to see
// whether the money arrived - the same order the Payments page nets to zero, the buyer's list
// labels "Refund issued", and the order's own page describes as refunded.
//
// The word is not decided here: `refundWordInsteadOfPaid` is the rule the buyer's page prints
// with, and most of what it reads already arrives with this list, because the Payments columns
// net the same money (NET_MONEY_SELECT carries the settled figure, the status and the bank's
// loss record). What was missing is the refund sweep's own guards: a row the sweep has stopped is
// a row whose label is chosen beside a different sentence, and the three guards are columns the
// fold never sees. The buyer's list reads the same columns for the same reason
// (ORDER_BUYER_REFUND_GUARD_VIEW).
//
// Select-only: the guards never leave the server, and the response carries the word rather than
// the figures behind it.
const ORDER_ADMIN_PAYMENT_WORD_VIEW = {
  needsReconciliationAt: true,
  fundsFrozenAt: true,
  openCaseId: true,
  // The provider's refusal, as the timestamp the refusal wrote. The word above the line is the
  // refund reader's answer for the `manual` status a refusal writes - "Refund by hand" - so the
  // list had one pill saying nobody has paid this back yet and nothing saying why, and a refund
  // the provider refused was indistinguishable from a refund nobody had attempted (row: admin
  // orders list, one pill, no second line). Selected here because it is the record of the answer,
  // not a state the list would have to re-fold.
  //
  // The kind rides with it for the same reason it rides with the stamp on the detail: the line and
  // the word above it are chosen by readers that ask which refusal the row carries, and a stamp
  // read without its kind answers "a send was refused" for a refused check. Read only - the
  // response picks its fields from the views, so neither column is sent.
  refundProviderRefusedAt: true,
  refundRefusalKind: true,
} as const;

// Every order, one page at a time, with the search and the status filter in the
// query. Anything outside ORDER_STATUSES is refused rather than run as a filter
// that matches nothing: a typo would otherwise look like "no orders".

/**
 * A row the admin list could not price, named rather than dropped.
 *
 * The columns the query's own projection carried are still true and are still sent - the reference,
 * the buyer, the shop, the status - and every figure the enrichment would have computed is null
 * rather than zero: `tookMoney: null` is not "no money was taken", it is "this build could not say",
 * and the page prints that instead of a number. `unpricedStep` names what failed, so the row and the
 * log say the same thing.
 *
 * Nothing here reads a field the enrichment was needed to compute: a fallback that reached for one
 * would throw again inside the catch.
 */
const unpricedAdminOrderRow = (order: any, step: string) => ({
  id: order?.id ?? null,
  orderNumber: order?.orderNumber ?? null,
  status: order?.status ?? null,
  createdAt: order?.createdAt ?? null,
  paymentMethod: order?.paymentMethod ?? null,
  total: order?.total ?? null,
  user: order?.user ? { name: order.user.name ?? null, email: order.user.email ?? null } : null,
  shop: order?.shop ? { name: order.shop.name ?? null } : null,
  platformFee: null,
  sellerEarning: null,
  tookMoney: null,
  feeRecorded: null,
  refundReserved: false,
  // No word from the priced reader: `paymentWord` is what that reader decides, and this row is the
  // one where it could not decide. The Orders page falls back to the status column.
  paymentWord: null,
  paymentCaveat: null,
  unpriced: true,
  unpricedStep: step,
});

export const getAdminOrders = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;

    // The search and the status filter used to run in the browser over the ten
    // rows on screen, so "search" found nothing that was on another page and the
    // count under the title was the count of the visible page. Both are part of
    // the query now, and they combine: a status and a search narrow together.
    const q = String(req.query.q ?? "").trim().slice(0, MAX_ORDER_SEARCH);
    const status = String(req.query.status ?? "all").trim() || "all";
    // The accepted set is every word an order can hold, which is what the list
    // itself returns: isDeleted:false includes the two words a checkout writes
    // before money arrives, and this filter used to refuse them, so an operator
    // could see those rows in "all" and neither select nor hide them.
    if (status !== "all" && !isOrderStatus(status)) {
      throw new ValidationError(
        `Unknown order status "${status}". Use one of ${ORDER_STATUSES.join(", ")}, or all.`,
      );
    }

    const where: any = { isDeleted: false };
    if (status !== "all") where.status = status;
    if (q) {
      // An order id is an ObjectId, and the tables print only its last six
      // characters, so a prefix has to find the order it came from. The clause
      // turns a hex prefix into the id range that starts with it, which the _id
      // index answers - see orderIdSearchClause.
      const byId = orderIdSearchClause(q);
      // The value is escaped before it reaches the filter: `contains` on the
      // Mongo connector becomes a regex, so an unescaped metacharacter typed in
      // the search box would be a pattern. `mode: "insensitive"` is what makes
      // the match ignore case on the nested user and shop filters.
      const rx = escapeRegex(q);
      where.AND = [
        {
          OR: [
            ...byId,
            { user: { is: { name: { contains: rx, mode: "insensitive" } } } },
            { user: { is: { email: { contains: rx, mode: "insensitive" } } } },
            { shop: { is: { name: { contains: rx, mode: "insensitive" } } } },
          ],
        },
      ];
    }

    const [orders, total] = await Promise.all([
      prisma.orders.findMany({
        where,
        skip,
        take: limit,
        // A projection, not the whole rows: this search used to `include` the
        // buyer with `omit: password` and the shop whole, and return the rows as
        // they came, so the admin order search carried the buyer's email, phone,
        // role and flags and the shop's address, seller id and social links.
        select: {
          ...orderLineView("admin"),
          // The refusal mark, so the queue can say why a held order is held. Read
          // only: no handler here writes it, and the release itself is untouched.
          ...ORDER_ADMIN_RELEASE_REFUSAL_VIEW,
          // The two money columns this list feeds (the Payments page's "Seller
          // Earning" and "Admin Fee") are answered here rather than in the
          // browser, from the same module the seller's Payments page uses. The
          // page used to recompute them from `total` for every row the list
          // returned, which included checkouts nobody paid for and money that had
          // been given back (row 408).
          ...NET_MONEY_SELECT,
          // The payment column's refund facts: what the word below is chosen from.
          ...ORDER_ADMIN_PAYMENT_WORD_VIEW,
          user: { select: orderAdminBuyerSelect() },
          shop: { select: orderAdminShopSelect() },
        },
        orderBy: {
          createdAt: "desc",
        },
      }),
      prisma.orders.count({ where }),
    ]);
    const totalPages = Math.ceil(total / limit);
    res.status(200).json({
      success: true,
      orders: orders.map((order: any) => {
        // One row the list cannot price must not take the page down with it. The enrichment
        // below reads the row's own shape - the money figures, the payment word, the caveat -
        // and a shape nothing here anticipated throws inside it, which turns one order into a
        // 500 for the operator paging the queue. So each row is priced inside its own guard: a
        // row that throws comes back named, with the step that failed and no figure claimed,
        // and the rows around it are untouched. `step` is what the person reading the row is
        // told; the log line is what a developer reads.
        let priced: any;
        let step = "the money figures";
        try {
          // What the platform took and what the shop keeps, net of refunds, or null
          // when the order took no money at all - a pending checkout, a cancelled
          // order, an abandoned one. The screen prints the number when there is one
          // and says so when there is not, instead of computing a fee out of a total
          // nobody paid.
          const money = countsAsSale(order) ? orderMoneyOf(order) : null;
          // The word is computed here rather than inside the literal so the step marker can name it:
          // a row whose word cannot be read is a different report from one whose figures cannot, and
          // a single marker for the whole object would say "the money figures" about both.
          step = "the payment word";
          const paymentWord =
            refundWordInsteadOfPaid(
              {
                ...order,
                refundSweepStopped: refundSweepStoppedBy(order),
                state: orderStateForScreen(order.stateProjection, order.stateVersion, [], order.refundedMinor ?? null),
              },
              order.status,
            ) ?? order.status;
          step = "the refund caveat";
          const paymentCaveat = operatorRefundCaveatOf(order);
          // What is left of the row is its own fields: the projection, the buyer and the shop. A
          // throw there is a shape nothing here anticipated either, and it has its own name so the
          // report does not blame a figure the row never reached.
          step = "the row's own fields";
          priced = {
            ...orderResponse(order, {
              ...orderLineView("admin"),
              ...ORDER_ADMIN_RELEASE_REFUSAL_VIEW,
            }),
            user: order.user ? pickFields(order.user, ORDER_ADMIN_BUYER_VIEW) : null,
            shop: order.shop ? pickFields(order.shop, ORDER_ADMIN_SHOP_VIEW) : null,
            platformFee: money ? money.platformFee : null,
            sellerEarning: money ? money.sellerEarning : null,
            // Three states, and the screen needs all three: no money was taken
            // (both figures null, tookMoney false), money was taken and its fee is
            // recorded, and money was taken but no fee was ever recorded
            // (feeRecorded false). Printing 0.00 for the third would claim the
            // platform took nothing, which is a guess about someone's money.
            tookMoney: money !== null,
            feeRecorded: money ? money.feeRecorded : false,
            // A refund that is committed but has not settled. The figures stay at
            // full value - that is the reservation rule every dashboard uses - but
            // this is the one screen where someone reconciles against Stripe, so it
            // has to be able to say the money is on its way back.
            refundReserved: money ? money.refundReserved : false,
            // The payment column's word. "Paid" is a claim about where the money is, and a
            // refunded row contradicts it, so the refund reader answers the column instead - the
            // same rule, from the same function, that the buyer's order page prints. Only "Paid"
            // is replaced: a cancelled order keeps its own word because the refund line is a
            // second fact rather than a second answer, and a failed refund leaves the money where
            // it was, which is what "Paid" still says.
            //
            // The sweep's stop is computed here because it is not a field of the row: the three
            // guards are columns, and the reader takes the one token they add up to. Without it a
            // row nobody is asking about any more keeps the promise the retry sentence makes.
            // The word reads the fold the money beside it reads. `refundViewOf` answers from
            // `state.moneyState` when it is there, and the row carries the snapshot from
            // NET_MONEY_SELECT - but nothing handed it over, so a row whose columns are silent and
            // whose fold says refunded fell through to `order.status` and printed "Paid" above money
            // the same screen priced at zero. No events are passed, because the money readers do not
            // read them either: both take the snapshot or fall back to the columns together.
            paymentWord,
            // The operator's second line, from the same payload and the module that holds the
            // sentence: the page prints what it is sent rather than reading the row's facts a
            // second time. Null on every row the provider never refused, so the ordinary row
            // renders nothing under its pill.
            paymentCaveat,
          };
        } catch (error: any) {
          logger.error(
            `Admin order list: order ${order?.id ?? "(no id)"} could not be priced at ${step}, and the row is returned unpriced: ${error?.message ?? error}`,
          );
          priced = unpricedAdminOrderRow(order, step);
        }
        return priced;
      }),
      currentPage: page,
      totalPages,
      total,
    });
  } catch (error) {
    return next(error);
  }
};

// A stamped order needs a person, and until this queue existed the only place
// that said so was the one notification written when the stamp landed.
//
// The stamp means "a person is deciding": claimableOrderWhere refuses to complete
// the order, and both lifecycle sweeps leave it alone, so nothing automatic moves
// it. What it needed was somewhere a person looks, with the action beside the row
// - the clear route already re-checks the units and completes the order, so this
// screen reads and the existing endpoint writes.
export const getReconciliationQueue = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;

    const where = stampedOrderWhere();

    const [orders, total] = await Promise.all([
      prisma.orders.findMany({
        where,
        skip,
        take: limit,
        // Only what a person deciding needs. The order row carries addresses,
        // line items and payment ids this queue has no use for, and the buyer is
        // id and name on purpose: an admin list is not the place to widen what
        // the dashboard holds about a buyer.
        select: {
          id: true,
          status: true,
          // Whether the order has a case for a refund to be decided on. The screen's sentence for a
          // committed-but-unsettled refund named "the case on the order page" on every row, and a
          // cancelled order under a dispute has none: the sentence sent a person to a panel that
          // does not exist for that order. The column is what lets the sentence name a case only
          // where there is one.
          openCaseId: true,
          // The label the buyer reads out and support searches by. The row is decided by a person
          // who then has to name it to somebody, and until this column was here the only name the
          // screen had was six characters of the id - the same order the buyer sees as ORD-1042.
          orderNumber: true,
          // `total` is deliberately NOT here. It is a non-nullable Float in the schema and the
          // collection can hold a row without one, and Prisma converts the whole answer rather
          // than the row: one such row took this queue down for every admin, with a 409 and zero
          // rows, because the read is one `findMany` over the page. The figures are read raw
          // below, where an absent value arrives as absence instead of as a conversion failure.
          paymentMethod: true,
          // The money, so the screen can stop offering a completion that the
          // clear route would refuse anyway.
          refundStatus: true,
          // The commitment, and the money that actually moved. The screen classifies the row
          // from the second and names the first, because a decision writes its amount here
          // before anything is paid.
          refundedMinor: true,
          refundSettledMinor: true,
          // Row five. An amount owed back is a refund on the record with no committed figure, and
          // the server's own predicate counts it (hasRefundOnRecord, refund-on-record.ts:26-38).
          // Without the column the queue read such a row as untouched and offered the close.
          refundOwedMinor: true,
          // The figures the record-level refusal reads to price what is still owed
          // (owedAgainstRecordedCapMinor: a legacy row carries the whole total in the column above
          // beside a settled marker) and to tell a dispute the bank decided from one it is still
          // deciding. Without them the queue's refusal would differ from the clear's on exactly the
          // rows row 2233 was filed about.
          refundSettledBaseMinor: true,
          chargebackLostAt: true,
          chargebackLostMinor: true,
          needsReconciliationAt: true,
          reconciliationReason: true,
          reconciliationKind: true,
          createdAt: true,
          user: { select: { id: true, name: true } },
          shop: { select: { id: true, name: true } },
        },
        // Oldest stamp first: that order has been waiting longest for a decision.
        // The id is the tiebreak, so a page boundary cannot show the same row
        // twice when two stamps share a millisecond.
        orderBy: [{ needsReconciliationAt: "asc" }, { id: "asc" }],
      }),
      prisma.orders.count({ where }),
    ]);

    // The page's figures, read the way the collection actually stores them. `total` was in the
    // select above until a row without one answered every admin a 409: a typed read converts the
    // page, so a single unreadable cell refused the queue rather than the cell. Raw, an absent or
    // null figure arrives as `null` and the row keeps its place; the screen prints that the figure
    // could not be read, which is the difference between one unreadable row and no queue at all.
    const pageIds = orders.map((order: any) => String(order.id));
    const totalById = new Map<string, number | null>();
    if (pageIds.length > 0) {
      const rawTotals: any = await prisma.orders.aggregateRaw({
        pipeline: [
          { $match: { _id: orderIdsEitherType(pageIds) } },
          { $project: { total: 1 } },
        ],
      });
      for (const raw of Array.isArray(rawTotals) ? rawTotals : []) {
        const parsed = parseMongoValue(raw) as Record<string, any>;
        const id = String(parsed?._id ?? "");
        if (!id) continue;
        const figure = parsed?.total;
        totalById.set(id, typeof figure === "number" && Number.isFinite(figure) ? figure : null);
      }
    }

    // A row whose buyer row is absent cannot be worked from this screen - there is nobody to pay -
    // and it used to fail the whole page instead: the relation was declared required, Prisma threw
    // on the row, and every page answered 500. The declaration is optional now, so the row arrives
    // with `user: null` and this is the seatbelt that keeps it out of the list.
    //
    // Skipped, and counted where the operator can see it: the queue prints the count and the ids
    // beside the list, and a page whose every row was skipped says so instead of drawing an empty
    // queue. Silent skipping is the same defect in a quieter form: the page would look complete
    // while rows it exists to decide about were missing from it, and the total would disagree with
    // what is on screen with nothing to explain the gap. The count is answered here rather than
    // derived on the screen because this is the only place that knows which rows were dropped.
    const renderable = orders.filter((order: any) => order?.user?.id);
    const skippedOrderIds = orders
      .filter((order: any) => !order?.user?.id)
      .map((order: any) => String(order.id));
    if (skippedOrderIds.length > 0) {
      logger.warning(
        `[reconciliation-queue] page ${page} skipped ${skippedOrderIds.length} stamped order(s) with no buyer row: ${skippedOrderIds.join(", ")}. They stay stamped and stay out of the list until the buyer row is repaired.`,
      );
    }

    // The refusal the screen prints, decided here rather than recomposed there: one computation of
    // one fact, so the queue and the clear cannot disagree about the same row (row 2233).
    const withRefusals = renderable.map((order: any) => ({
      ...order,
      // `null` when the collection holds no readable figure for this row, so the screen can say
      // so rather than print a zero nobody recorded.
      total: totalById.get(String(order.id)) ?? null,
      recordRefusal: recordRefusalForQueue(order),
    }));

    res.status(200).json({
      success: true,
      orders: withRefusals,
      // Both numbers, because they answer different questions: `total` is how many orders are
      // stamped and waiting, `skipped` is how many of this page could not be shown. A screen that
      // prints only the first would look complete.
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      total,
      skipped: skippedOrderIds.length,
      skippedOrderIds,
    });
  } catch (error) {
    return next(error);
  }
};

// A refund that needs a person has to land somewhere a person looks.
//
// Nothing in admin-ui or seller-ui read refundStatus, so a refund the payment
// provider could not settle existed only as a notification that scrolled away:
// no list, no filter, no queue. This is that queue. It holds the two states
// that mean a person has to act - "manual" (the provider refused, or the money
// has to be sent by hand) and "manual_pending" (a hand refund someone started
// and has not finished) - plus the "pending" refunds the reconciliation job has
// retried past the point where retrying can help, which look exactly like a
// refund still in flight unless they are listed separately, plus the
// "unverified" refunds no read could answer: the settle route asks the provider
// again and refuses while it still cannot read one, so without this list a person
// who checked the provider by hand has no screen to record it on.
// Defined beside the reinstatement arm that also decides from it, and re-exported here so every
// existing importer reads the same one list. See utils/refund-queue-statuses.ts for why it is not
// spelled in two places. Imported and then re-exported rather than `export ... from`, because this
// module reads the value itself below and a re-export alone leaves no local binding to read.
import {
  REFUND_QUEUE_LISTED_STATUSES,
  REFUND_QUEUE_STATUSES,
} from "../../utils/refund-queue-statuses";
import { readOrderLog } from "../../utils/order-log-rows";
// The queue reads the listed list; the reinstatement arm reads the narrower one. Both are
// exported so a reader can see the difference rather than infer it from the query below.
export { REFUND_QUEUE_LISTED_STATUSES, REFUND_QUEUE_STATUSES };

/**
 * What a row says when it is listed with nothing left to do: a refund that stopped retrying
 * on a payment the bank already took back. The row stays visible so a person can see and
 * report it (the missing exit is tracked as row 1298). It is not work, and the hand-payout
 * guard refuses it, so the sentence must not read like an instruction: a row that reads like
 * work whose first move is a 409 is a support ticket.
 */
export const REFUND_QUEUE_LISTED_AFTER_LOSS_NOTE =
  "The bank already took this payment back, so nothing is owed on this row and no refund is sent from here. Recording the loss closes it: the order keeps the loss named.";

/**
 * What a row says when its loss is already recorded and there is no refund on it at all.
 *
 * Row 4311's shape: a cancelled order whose payment the bank took back, whose loss a person recorded
 * and whose refund state is empty. There is no work on it - the lost-chargeback close refuses anything
 * that is not Paid, and the settle route refuses a row with no refund waiting - so the row says that
 * rather than offering a control that answers 409. It is listed so the loss can be seen, which is the
 * whole reason the display arm exists.
 */
export const REFUND_QUEUE_LOSS_RECORDED_NO_ACTION_NOTE =
  "The bank took this payment back and the loss is recorded on the order, so there is no refund to send and nothing left to do here. The row stays listed so the loss can be seen - no other queue shows it - and not because it is waiting on a person.";

/**
 * What an order says when the provider answered the send itself and refused it.
 *
 * Both doors that send a refund write this sentence, and it is the only sentence either may use to
 * say an attempt was made and answered: the permanent read failure (`manualReason:
 * "provider-unreadable-permanent"`, the pre-flight `refunds.list` read failing in a way asking
 * again cannot change) asked nothing, so a person checking with the provider is its next step
 * rather than sending the money another way. The reason that selects this
 * sentence is typed in `processRefund.ts`; the words live here, with the two writers.
 */
export const PROVIDER_REFUSED_SEND_NOTE =
  "The payment provider answered that it will not send this refund. A person has to send it another way; asking again cannot change the answer.";
// The reconciliation job retries a pending refund on a fixed backoff:
// REFUND_RETRY_BACKOFF_MS in order-lifecycle.job.ts has four steps, so the
// attempt count that never gets a backoff - the first one the job will not
// retry - is 4, not 3. Kept in step with that array on purpose.
/**
 * The rows the refund queue lists that carry a recorded chargeback loss and have not been closed on
 * it yet - row 1298's remaining shape.
 *
 * Typed `Prisma.ordersWhereInput` on purpose, and that type is the point rather than tidiness: the
 * first version of this clause was written inline inside the queue's arm and named
 * `chargebackLossMinor`, which is the API's display figure and not a column. Nothing caught it -
 * the arm's object was cast to `ordersWhereInput` as a whole, which swallows a key that names
 * nothing, and the spec reproduced the invented key in a hand-written literal, so the suite was
 * green over a query that would have thrown. Returned as a typed value, an unknown key here is a
 * compile error, and the spec asserts this function's own output rather than a copy of it.
 */
export const listedAfterLossWhere = (): Prisma.ordersWhereInput => ({
  AND: [
    chargebackLossRecordedWhere() as Prisma.ordersWhereInput,
    // The column the order records, not the API field the screen shows: `chargebackLostMinor`.
    { chargebackLostMinor: { gt: 0 } },
    unset("chargebackLossClosedAt") as Prisma.ordersWhereInput,
  ],
});

export const REFUND_QUEUE_STUCK_ATTEMPTS = 4;

const hasRefundProviderToConfirm = (paymentMethod: string | null, paymentIntentId: string | null): boolean =>
  Boolean(paymentIntentId) &&
  !isCashOnDeliveryOrder(paymentMethod) &&
  // A channel comparison, not a label test: "paymob" was a string this file spelled for itself,
  // and the module that owns the mapping is the only place that should know a spelling.
  channelOf({ paymentMethod }) !== CHANNELS.PAYMOB;

export const getRefundsNeedingAttention = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;

    // A case decision is a refund someone has to finish, and the case route is the
    // only thing that can finish it. The order row cannot be asked on its own:
    // charge.refunded marks an order "refunded" on purpose when the provider pays
    // the refund itself, which takes it out of the statuses this queue lists
    // (REFUND_QUEUE_LISTED_STATUSES), while the
    // case it was decided for still sits decided + manual_pending waiting for a
    // person. Nothing else lists that case - the default case list is status in
    // (open, awaiting_seller) - so without this arm the case is unreachable from
    // every screen from the moment the event lands until somebody opens the order.
    const casesAwaitingASettle = await prisma.order_cases.findMany({
      where: { refundStatus: "manual_pending", status: "decided" },
      // The overdue clock rides this read rather than a second one: the queue already asks
      // for these rows to decide whether a case owns the refund, and the stamp is on the
      // same row. No extra read for the page.
      select: { orderId: true, handPayoutOverdueAt: true },
    });
    const caseOrderIds = [
      ...new Set(casesAwaitingASettle.map((row: any) => row.orderId).filter(Boolean)),
    ];
    // By order, because the row the queue builds is an order's. A case stamped overdue is
    // the row that says a person still has to record a payout, and the screen cannot see
    // the case's columns from the order.
    const handPayoutOverdueByOrder = new Map<string, any>();
    for (const row of casesAwaitingASettle as any[]) {
      if (row?.orderId && row?.handPayoutOverdueAt) {
        handPayoutOverdueByOrder.set(String(row.orderId), row.handPayoutOverdueAt);
      }
    }

    // A case the sweep has given up on: its order refuses the case's mark permanently (a
    // Cancelled order, or an order row that is gone), so no pass can hold its money and none can
    // decide it either - the decision phase reads frozen orders. The stamp is the only place that
    // state is written, and until this arm nothing read it, so the case was recorded where nobody
    // looked. It is listed here so a person can decide it, which is the whole point of recording
    // the refusal: nothing about the money is decided by the stamp, and this queue shows the row
    // rather than acting on it.
    // Only `order_cancelled` is read, and the exclusion is the point rather than a narrowing for
    // tidiness: a case stamped `order_missing` has no order row, and this queue's rows come from
    // `prisma.orders.findMany`, so its id matches nothing and it cannot be shown here whatever the
    // where says. Reading it would have put a sentence on the screen for a row that never renders -
    // a visibility claim with nothing behind it. That state is recorded on the case and named in
    // the sweep's run summary; a screen for it is its own row.
    const casesTheSweepGaveUpOn = await prisma.order_cases.findMany({
      where: {
        status: { in: ["open", "awaiting_seller"] },
        freezeRefusedAt: { isSet: true, not: null },
        freezeRefusedReason: "order_cancelled",
      },
      select: { orderId: true, freezeRefusedReason: true },
    });
    const strandedOrderIds = [
      ...new Set(casesTheSweepGaveUpOn.map((row: any) => row.orderId).filter(Boolean)),
    ];
    const freezeRefusedByOrder = new Map<string, string>();
    for (const row of casesTheSweepGaveUpOn as any[]) {
      if (row?.orderId && row?.freezeRefusedReason) {
        freezeRefusedByOrder.set(String(row.orderId), String(row.freezeRefusedReason));
      }
    }

    // A refusal writes nothing on the order, and the order-side arm below reads that
    // field and nothing else. settle-pending-refund marks a Cancelled order "manual"
    // with no case involved, and charge.refunded writes it too, so an order can carry
    // the queue's status before any case exists; a case opened on it afterwards can
    // decide the buyer is owed nothing, and the queue would keep offering a hand
    // refund the decision refused (row 903). The case-driven arm above is left alone
    // on purpose: a decision that does grant a refund writes manual_pending, which is
    // what puts the order back in the queue through that arm.
    const casesRefusingTheRefund = await prisma.order_cases.findMany({
      where: { status: "decided", decisionOutcome: "no_refund" },
      select: { orderId: true },
    });
    const refusedOrderIds = [
      ...new Set(casesRefusingTheRefund.map((row: any) => row.orderId).filter(Boolean)),
    ];

    // The drifted payments, asked before the query rather than through a relation this collection
    // does not have. An empty set matches nothing, so the arm is always present and there is no
    // branch for a wrong set to take; a payment-level drift lists its orders here even when no row
    // has been stamped yet, which is the state the two statements used to be able to leave.
    const driftedPaymentIntentIds = [
      ...(await prisma.payment_drifts.findMany({
        where: unclearedDriftWhere(),
        select: { paymentIntentId: true },
      })).map((row: any) => row.paymentIntentId),
    ];
    // Every payment that has a drift row AT ALL, cleared or not. The order-stamp arm excludes
    // against this set rather than against the uncleared one, and the difference is the whole
    // reason this arm cannot simply be deleted: a person clearing the payment's row empties the
    // uncleared set, and an exclusion built from that set would become `notIn: []` in the same
    // moment - so the remaining stamped orders on the payment would list one per order and the
    // fan-out would come back one clear later. A payment with a drift row has already had its say
    // through that row; its stamps are not a second fact. Only a payment with NO row at all keeps
    // the stamp arm, which is the genuinely legacy stamp - written before `payment_drifts` existed.
    const paymentsWithAnyDriftRow = [
      ...(await prisma.payment_drifts.findMany({
        select: { paymentIntentId: true },
      })).map((row: any) => row.paymentIntentId),
    ];
    // ONE ROW PER DRIFTED PAYMENT, not one per order on it (row 1682). A payment-level drift is one
    // fact about one payment - `payment_drifts` holds it once - so listing every order that hangs
    // off that payment put N copies of one fact on page one and pushed the actual work off it.
    // The representative is the lowest order id on the payment that a case has not refused: an
    // ObjectId's first four bytes are its timestamp and hex ordering follows byte order, so that is
    // the OLDEST order on the payment to the second. Inside one second it falls to the machine and
    // counter bytes, which is deterministic but not chronological - so "oldest to the second" is
    // what this is, and a reader is not being shown an arbitrary member of the payment.
    //
    // The order stamp keeps its own arm below, for the orders whose payment has no
    // payment-level row at all: a row stamped before `payment_drifts` existed, or by a path that writes
    // only the order column. Where both speak for the same payment the payment-level row wins and
    // the order arm excludes that payment, so one drift cannot be counted twice - once through the
    // payment and once per stamped order - which is the double count this split has to avoid.
    const driftedPaymentOrders = driftedPaymentIntentIds.length
      ? (
          await prisma.orders.findMany({
            where: { paymentIntentId: { in: driftedPaymentIntentIds }, isDeleted: false },
            // The case is read here, on the same rows that pick the representative, because the
            // clear control needs one and the representative is not where it has to live. A
            // drifted payment is one fact about the payment, and the case a person records the
            // figure on can sit on any order of it - the clear route derives its order from the
            // case and asks the drift of the payment, so a sibling's case passes every guard.
            select: { id: true, paymentIntentId: true, openCaseId: true, orderNumber: true },
            orderBy: { id: "asc" },
          })
        ).filter((row: any) => row?.id && !refusedOrderIds.includes(row.id))
      : [];
    const driftedPaymentRepresentativeOrderIds = [
      ...driftedPaymentOrders
        .reduce((one: Map<string, string>, row: any) => {
          if (!one.has(row.paymentIntentId)) one.set(row.paymentIntentId, row.id);
          return one;
        }, new Map<string, string>())
        .values(),
    ];
    // The rows the drift arm below lists on their PAYMENT's drift rather than on their own stamp.
    // A payment-level drift is one fact about the payment, and the row that shows it is one order of
    // it - an order whose own `refundUnattributedAt` is null, because the stamp was never written on
    // an order. So the payload cannot ask that column and get the right answer: the row is here
    // because of how it was selected, and the reason has to travel with the selection.
    const driftedPaymentRepresentative = new Set(driftedPaymentRepresentativeOrderIds);
    // The cases a drifted payment's row can record a figure on, wherever on the payment they sit.
    // The row is built from the representative order and the case does not have to be that
    // order's: the clear route derives its order from the case and asks the drift of the payment,
    // so a sibling's case passes every guard. What the representative still decides is what the
    // row displays; it stops deciding whether the one action that ends the state is offered.
    //
    // Every distinct case, not the first one. Two orders on one payment can each carry an open
    // case, and then the row has a choice it has no ground to make - both cases clear the same
    // payment-level mark, and the figure a person types is priced against the order its case
    // belongs to, so the two doors lead to different arithmetic. The row says that state rather
    // than picking by id order.
    const casesOnDriftedPayment = new Map<
      string,
      { caseId: string; orderNumber: string | null }[]
    >();
    for (const row of driftedPaymentOrders as any[]) {
      const key = String(row?.paymentIntentId ?? "");
      if (!key || !row?.openCaseId) continue;
      const list = casesOnDriftedPayment.get(key) ?? [];
      const caseId = String(row.openCaseId);
      if (!list.some((one) => one.caseId === caseId)) {
        list.push({ caseId, orderNumber: row.orderNumber ? String(row.orderNumber) : null });
        casesOnDriftedPayment.set(key, list);
      }
    }
    const where = {
      // A plain false. Prisma cannot express "no value there" for this field: it
      // is required in the schema, so `isSet: false` is refused at runtime, and
      // `false`, `not: true` and `NOT: { isDeleted: true }` all miss a document
      // that has no isDeleted at all. The backfill writes false on those
      // documents in raw Mongo, which is what brings them into this read.
      isDeleted: false,
      OR: [
        {
          AND: [
            // The queue's listed states, not the arm's: an unverified refund is a row a person
            // can work here and nowhere else, and it is not a payout waiting to be made.
            { refundStatus: { in: [...REFUND_QUEUE_LISTED_STATUSES] } },
            // Not an order a case already decided owes nothing.
            ...(refusedOrderIds.length ? [{ id: { notIn: refusedOrderIds } }] : []),
            // Not an order the bank already took the money back on - unless the loss is
            // recorded and the row has not been closed on it yet. A display rule, not money:
            // the loss is recorded on the order and the seller's side of it is the ledger's,
            // so a row here would ask a person to send a refund that is not owed. Asked
            // through the shared clause rather than through this column, because the guard
            // answers on the amount by itself: a row carrying the amount with the marker never
            // written would stay in this queue and the payout of it would then be refused when
            // the person tried.
            //
            // The second branch is row 1298's remaining shape. A loss recorded on a refund that
            // is `manual` or `manual_pending` was excluded by this clause and reached by no other
            // arm - the stuck-pending arm lists `pending` only - so the row that has an exit
            // (`settleManualOrderRefund`'s close, on the figure the person names) was listed
            // nowhere and the exit was reachable by nobody. It is listed here now, and it is the
            // close that closes it: `listedAfterLoss` gives it that kind instead of a payout, and
            // a row already closed on its loss stays out on the stamp.
            {
              OR: [
                // Cast for the reason the narrowed typecheck found: the two shared clauses answer
                // `{ isSet: boolean }` and a union of plain object literals, and inside an array of
                // `ordersWhereInput` the inferred element type is wider than Prisma's own. The
                // values are the clauses' and are unchanged; the cast names the type they already
                // are at the call site, where Prisma reads them.
                chargebackLossAbsentWhere() as Prisma.ordersWhereInput,
                listedAfterLossWhere(),
              ],
            },
          ],
        },
        {
          refundStatus: "pending",
          refundAttempts: { gte: REFUND_QUEUE_STUCK_ATTEMPTS },
          // A row a person already closed on its recorded loss is done: the close stamps this and
          // leaves the status pending on purpose, so without the clause the row came straight back
          // with its button and invited a second press.
          //
          // `unset`, not `chargebackLossClosedAt: null`. A bare null filter matches nothing on Mongo
          // for a row where the field was never written, and every row that predates this column is
          // exactly that - the integration flow that seeds a stuck pending refund on a fresh
          // database caught it, naming the row that had vanished from the queue. `unset` is the
          // two-arm OR this tree already uses for every optional column, for this reason.
          AND: [unset("chargebackLossClosedAt")],
          // The same exclusion as the arm above, because the same defect sits here: a
          // refund the provider may still be sending that a case then refused is not
          // work for a person either, and this arm reads the order's status alone just
          // as that one does (row 905's review, one arm over).
          // No loss clause here, and the asymmetry is deliberate. This arm exists for a row
          // that has run out of retries and has nobody else to settle it: a row that is
          // pending with a loss and four attempts is a row with no exit, and hiding it would
          // turn something a person can see and report into something nothing shows. The
          // missing exit is tracked as row 1298. The hand-payout guard already refuses the
          // payout on the loss, so what shows here is a display, not a way to send money.
          ...(refusedOrderIds.length ? { id: { notIn: refusedOrderIds } } : {}),
        },
        // The order a case decided and nobody has settled yet, whatever the
        // provider's own event wrote on the row afterwards.
        //
        // This arm keeps no loss clause for the same reason as the arm above: a case that
        // decided a refund on a payment the bank then took back still has to be visible so a
        // person can close it, and the hand-payout guard refuses the payout on the loss. A
        // display is not a payout.
        ...(caseOrderIds.length ? [{ id: { in: caseOrderIds } }] : []),
        // The case the sweep can never freeze. Its order carries no mark, so no other arm here
        // asks for it, and the case is open: without this line the state the sweep records is one
        // nothing shows.
        ...(strandedOrderIds.length ? [{ id: { in: strandedOrderIds } }] : []),
        // The fourth meaning, and the one that had no arm: the provider moved money this order
        // cannot account for, so the two records disagree about what went back. The drift handler
        // stamps refundUnattributedAt and leaves refundStatus as it found it (orders.ts:3134), so a
        // stamped row whose refund still reads issued - or pending, or manual - matched none of the
        // three arms above and was invisible to every screen, while both case routes refuse to
        // price a decision on it (case-decision.ts:910, :1622). Someone has to check the difference
        // at the provider before anything is paid or recorded, and this is the queue that asks.
        // No status filter, deliberately, and the reason is the arm's purpose: the row it exists for
        // reads "refunded" on the order - a refund recorded as issued, and a provider figure that says
        // something else moved - so filtering on the statuses the other arms read would leave this arm
        // listing only rows they already list. What it is, in one line: the row the record cannot
        // place, whatever its refund status.
        {
          // The one row this payment's drift gets. `in` with an empty set matches nothing, so a
          // queue with no drift is the query it was before this arm existed.
          id: { in: driftedPaymentRepresentativeOrderIds },
        },
        {
          // `not: null`, not `isSet: true`: Prisma's isSet matches a field that holds an explicit
          // null, and the clear writes exactly that (`clearUnattributedRefund`, `cases.ts:2712`, sets
          // `refundUnattributedAt: null`). So every order ever cleared stayed in this queue for ever.
          // Measured on a real mongod and written down twice in this tree before this line departed
          // from it - `seller-ledger-write.ts:1164-1169` for `fundsFrozenAt`, and
          // `dispute-stamp-sweep.ts` uses `{ isSet: true, not: null }` at four sites. Absent is
          // matched by `isSet: false` and not by `isSet: true`; explicit null is matched by both.
          refundUnattributedAt: { not: null },
          // Only where no payment-level row speaks for the payment - cleared or not. That row is
          // the authoritative statement of the same fact, and listing both would show one drift
          // twice - once as the payment's row and once per stamped order - which is the double
          // count the split exists to avoid. It has to be "any row" and not "uncleared row": the
          // clear empties the uncleared set, so an exclusion built from it would let the remaining
          // stamps on the payment back in the moment a person answered the row. A payment with NO
          // row at all keeps this arm, so a stamp written before `payment_drifts` existed is still
          // visible here.
          // Two arms, not one, because `paymentIntentId` is optional on this collection: an order
          // written before checkout recorded an intent has the field absent, and Prisma on Mongo
          // does not match a negated literal against an absent field
          // (`packages/libs/mongo/unset.ts`, and `refund-obligations.ts:68` spells the same clause
          // for `refundStatus`). Those rows are not on a drifted payment - there is no payment to
          // check - so this arm has to keep them, and a bare `notIn` would drop them from the queue
          // without saying so.
          OR: [
            { paymentIntentId: { notIn: paymentsWithAnyDriftRow } },
            // The exception, and the one fact this arm cannot leave to the payment's row: this
            // order's own refund is recorded and has not settled. The payment's row says the
            // provider moved money nothing can place; this says a refund on THIS order is in
            // flight, which is a different statement, and no other arm lists it at zero attempts -
            // the queue's listed states are manual, manual_pending and unverified
            // (`REFUND_QUEUE_LISTED_STATUSES`), and the pending arm above needs the stuck
            // threshold. Before this clause the row's only listing was this arm, so the collapse
            // took a state off every screen: a person opening the payment's representative row
            // never learned that one of its orders was waiting on a refund.
            { refundStatus: "pending" },
            { paymentIntentId: { isSet: false } },
          ],
          // The row the record cannot place, whatever its refund status: that is what this arm
          // selects, and it is why it is keyed on the stamp alone.
          //
          // An order a no_refund case refused is out: nothing is owed on it, and a refund no order
          // can account for does not change that. The loss clause is not here, and the omission is
          // the same one arms 2 and 3 make: this is a display arm, and a drifted row that also
          // carries a recorded loss is a row where money moved, a loss was recorded and nothing on
          // any screen says the two disagree. Hiding it would put it back where it was before this
          // arm existed. The hand-payout guard refuses the payout on the loss, so a display is not a
          // payout here either.
          ...(refusedOrderIds.length ? { id: { notIn: refusedOrderIds } } : {}),
        },
        // The fifth meaning: a person typed what this order still owes. `clearUnattributedRefund`
        // (`cases.ts:2963`) writes the figure, the source and the cleared drift mark in one update
        // and writes no status at all, so the row matches none of the four arms above - and
        // `refundOwedSource` has never had a reader anywhere in the tree. This is its first.
        //
        // The shape is deliberately narrow: no status, a person's source, and a positive figure.
        // Every other row that carries a person's figure carries a status with it - a case's hand
        // refund writes `manual_pending` on the order (`case-decision.ts:2792`), a settled payout
        // writes `refunded` - so the status clause is what keeps this arm off a case-owned row and
        // off a row another arm already lists. Without it this would be a second selector for a
        // population that already has one.
        //
        // The exclusions are arm 1's, because this is a payout arm and not a display one: a case
        // that refused the refund leaves nothing owed, and a loss the bank already took back is
        // not owed either.
        {
          // The writer that puts a person's figure on an order writes no `refundStatus` at all,
          // so the column is ABSENT on the row this arm is for - and measured on the adapter,
          // `{ refundStatus: null }` matches an explicit null and NOT an absent column, while
          // `{ isSet: false }` matches the absent column alone. `unset()` is the wrong helper
          // here for that reason: its two-arm OR admits an explicit null too, and this arm is
          // for the rows the legacy writer leaves, not for rows something else nulled.
          refundStatus: { isSet: false },
          refundOwedSource: "person",
          refundOwedMinor: { gt: 0 },
          ...(refusedOrderIds.length ? { id: { notIn: refusedOrderIds } } : {}),
          // Spread, not an array element: this arm is one object, and the clause is the same one
          // arm 1 ANDs as its own element. The exclusion above is spread the same way for the same
          // reason: spreading an array into an object adds the key "0", and Prisma refuses the whole
          // filter with "Unknown argument `0`" - a 500 for every admin on every call, the moment one
          // case has refused a refund.
          ...chargebackLossAbsentWhere(),
        },
        {
          // Row 4311: a recorded chargeback loss that no person has closed, whatever the row's refund
          // state - and on the shape that found this, none at all. The reconciliation clear records
          // the loss and clears its stamp, and the stamp that says a person closed the row on its loss
          // is written by a route that refuses anything not Paid, so a cancelled order under a dispute
          // ends here: loss recorded, no stamp, no refund, and no queue holding it. The loss is still
          // doing work (the hand-payout guard refuses on it), so the row has to be visible somewhere,
          // and this is the screen a person checks for money on an order.
          //
          // A display arm, not a payout one, and listing the row is only half of it: the row must
          // also arrive without a control, because a button that answers 409 is the circle this row
          // exists to break. That half is the payload's: a row with no refund state gets no
          // `settleKind` and no `canSettle`, and carries `noActionReason` instead, which the screen
          // prints in place of the button. Before that, `listedAfterLoss` chose the close kind on the
          // loss alone and the row came back with "Record the loss" over a route that refused it.
          ...unclosedChargebackLossWhere(),
        },
      ],
    };

    const [orders, total] = await Promise.all([
      prisma.orders.findMany({
        where,
        skip,
        take: limit,
        // Only what a person working the queue needs: the order row carries
        // addresses, line items and payment ids the queue has no use for.
        select: {
          id: true,
          // The label every other admin surface prints for this order ("ORD-1044"),
          // so the queue's row and the order page behind its link name the same order
          // the same way. The id stays because the row's fallback for a number written
          // before the column existed is the id's tail, and because the link needs it.
          orderNumber: true,
          status: true,
          paymentMethod: true,
          paymentIntentId: true,
          total: true,
          refundStatus: true,
          // Why it needs a person. There is no refundError on an order: that
          // field belongs to order_cases, and asking for it here made Prisma
          // reject the whole query, so the screen read "could not be read".
          refundNote: true,
          refundOwedMinor: true,
          // The mark itself is already selected above, by #1676's drift arm, and this control reads
          // it from that same field: the clear route refuses an order whose payment is not marked,
          // so the row has to carry it. Only the case id is added here.
          //
          // The case a person's figure would be recorded on. The clear route takes a case id and
          // the row carries an order id, so the queue hands the open case over rather than making
          // the screen guess one. Null when no case is open on the order, and the row then offers
          // no control: there is nothing to record a figure on.
          openCaseId: true,
          refundAttempts: true,
          refundLastAttemptAt: true,
          refundedMinor: true,
          // What has actually gone back: the amount this row offers a person to
          // send is the cap less this, the same figure the settle route writes.
          refundSettledMinor: true,
          // The figure it stood at when this row's cap was written, so a reader can tell
          // money that settled since the cap from money that settled before it (row 1300).
          refundSettledBaseMinor: true,
          // Where the figure above came from. The fifth arm selects on it and the screen has to say
          // so: a figure a person typed and a figure the code computed are the same number in the
          // column, and the person about to send the money is entitled to know which one they have.
          refundOwedSource: true,
          // The drift stamp: money moved that this order cannot account for, so the row is here to
          // be checked at the provider rather than paid from here.
          refundUnattributedAt: true,
          // Whether the provider answered and refused. Not read here until now, so the payload
          // could not have carried it however the row was mapped: a refused row reached the queue
          // with nothing saying the provider had already been asked.
          //
          // And WHICH refusal, which is the question this row's note is actually chosen from:
          // `providerRefusedCheck` below asks `refundRefusalKindOf`, and until the column was
          // selected here that answer was always null - so the arm written for the check could
          // never fire and a refused check fell through to the stamp's send sentence.
          refundProviderRefusedAt: true,
          refundRefusalKind: true,
          // What the provider said when this refund was last attempted, or the fact that nothing is
          // live without a provider being asked. `none` says no refund is live for this order - a
          // provider answered it holds none, or the payment method means nothing could be live -
          // `unknown` is a question it did not answer, and a null reading says nobody asked yet or
          // the row predates the column. The queue's hand-payout sentence reads it: "nothing is
          // live" and "asked and did not answer" lead a person to different actions, and paying by
          // hand on the first is safe where on the second it may pay the buyer twice.
          refundProviderState: true,
          // Whether a chargeback stands between this row and a hand payout. The
          // screen cannot answer it: a queued refund keeps its status while the
          // payment is disputed, on purpose.
          needsReconciliationAt: true,
          reconciliationReason: true,
          reconciliationKind: true,
          chargebackLostAt: true,
          chargebackLostMinor: true,
          // Read by the selection below: a row closed on its loss is done, and nothing else on the
          // row says so.
          chargebackLossClosedAt: true,
          createdAt: true,
          updatedAt: true,
          user: { select: { id: true, name: true, email: true } },
          shop: { select: { id: true, name: true } },
        },
        // Oldest attempt first: the money has been sitting longest there.
        orderBy: [{ refundLastAttemptAt: "asc" }, { createdAt: "asc" }],
      }),
      prisma.orders.count({ where }),
    ]);

    // Whether each row's order has any history at all.
    //
    // One read for the page rather than one per row, and it is a presence question, not a log read:
    // the queue only needs to know whether the order has written anything, and the rows it is asked
    // about are the page's.
    //
    // Three answers, not two. A read that can return nothing has to say which nothing it returned -
    // an empty set here means "this order has no events", and a failed read means "we do not know",
    // and a marker that went quiet on a database hiccup would be worse than no marker, because the
    // person would then trust the row. So a failure answers null for every row on the page and the
    // screen says so rather than saying nothing.
    let ordersWithHistory: Set<string> | null = null;
    try {
      // Through `readOrderLog`, not a typed Prisma filter. `order_events.orderId` is
      // `@db.ObjectId`, so a filter naming the id once casts it to an ObjectId and a row holding a
      // plain string can never match it - and live orders carry their log under both types, with the
      // newest fact on some orders existing only under the string. A typed read here would answer
      // "no history" about an order that has one, which is the one thing this marker must never say.
      // The helper owns that match (orderLogMatch/orderIdEitherType), so this read cannot drift from
      // the fold's own.
      //
      // `take: 1` per order: presence is the whole question, and the row's payload is not.
      const seen = await readOrderLog(
        prisma,
        orders.map((row: any) => row.id),
        { take: 1 },
      );
      ordersWithHistory = new Set(
        (seen as any[]).map((row) => String(row.orderId ?? "")).filter(Boolean),
      );
    } catch (error) {
      ordersWithHistory = null;
    }

    res.status(200).json({
      success: true,
      // Which rows a person can actually settle, decided here rather than in the
      // screen: "manual" always, and "pending" once the reconciliation job has
      // retried it past its last backoff - nothing else will ever send that one.
      // "manual_pending" is a case's, and the case route settles it.
      orders: orders.map(({ paymentIntentId, ...order }) => {
        // The same rule the settle route refuses on, so the row cannot offer an
        // action the route will not take - and cannot tell a person to send money
        // the bank already took back.
        const disputeBlock = handPayoutBlockedByDispute(order);
        // A row pending with a loss and no retries left has no exit, and it is listed on
        // purpose so it can be seen and reported (row 1298). Its message says that instead
        // of the refusal, because a person should not have to press a row to learn that
        // nothing is owed.
        // The figure is part of the question, not decoration: the close route refuses a lost
        // chargeback that records no figure ("there is nothing to confirm and nothing to close
        // here"), so a queue that offers the control on that row offers one whose only outcome is
        // a 409. The row stays listed - the bank has taken money back and the row says so - with
        // no button, and the message under it says what is missing.
        // Three facts, and the third is the one the close writes: a row already closed on its
        // loss is not work, and without the stamp the row came back with its button and the person
        // was invited to close it again. The figure is part of the question too - the close route
        // refuses a lost chargeback that records no figure, so offering the control there offers
        // one whose only outcome is a 409.
        // Row 1298: the status is not part of the question. It was `pending` with its retries
        // spent, because that was the only shape this queue listed a loss row on; a loss recorded
        // on a `manual` or `manual_pending` refund was listed nowhere at all, so the shape the
        // queue most needed to show was the one it could not. What decides is the row's own facts:
        // the bank took money back, the order carries the figure, and nobody has closed it yet.
        // A row with no refund state at all. The close this kind offers is only meaningful where a
        // refund exists for it to end - it writes the status, the owed figure and the base - and the
        // settle route refuses a row with no refund waiting, so a row with an empty status has to be
        // asked about before the kind is chosen, not after a person has pressed the button.
        const hasRefundState = String((order as { refundStatus?: string | null }).refundStatus ?? "").trim() !== "";
        const lossRecordedOpen =
          disputeBlock.blocked &&
          disputeBlock.lost &&
          Math.max(0, Math.round(Number((order as { chargebackLostMinor?: number | null }).chargebackLostMinor ?? 0))) > 0 &&
          !(order as { chargebackLossClosedAt?: Date | null }).chargebackLossClosedAt;
        // Row 4311: the same loss, with nothing left to close. It is not work, so it gets no kind and
        // no control - it gets a sentence saying why it is here.
        const listedAfterLoss = hasRefundState && lossRecordedOpen;
        const lossRecordedWithoutRefund = !hasRefundState && lossRecordedOpen;
        // Three facts, one field, because the row has to say one thing about all of them: nobody
        // may send money on this row before the provider has been read. Money moved that the
        // record cannot place (the drift stamp); the provider answered and refused; and the
        // provider could not be read at all. Only the first was ever read here, so a refused or
        // unread row reached the person who sends the money with no warning on it.
        //
        // The second half is the selection: an order the drift arm listed because its payment
        // drifted carries no stamp of its own, so asking the column alone answered false and the row
        // said nothing about why it was in the queue - a person was handed a row with no reason on
        // it. The reason is the payment's and it is already known here, which is why it is carried
        // rather than re-derived: a third reading of the column would be a third thing to disagree.
        const driftUnattributed =
          driftedPaymentRepresentative.has(order.id) ||
          Boolean((order as { refundUnattributedAt?: unknown }).refundUnattributedAt);
        // The stamp, read raw and deliberately not through `providerRefusedRefund`: this is the
        // admin queue's "nobody may send money before the provider has been read" flag, and at an
        // operator surface the safe direction is to show the warning and cost a look, not to hide
        // it and cost money. A settled row keeps the warning, and a person reads the row.
        const providerRefused = Boolean(
          (order as { refundProviderRefusedAt?: unknown }).refundProviderRefusedAt,
        );
        // "unverified" is the state a refund nobody could read is parked in, and it is a status
        // rather than a stamp - so it is the second arm's whole mark, and the reason this needs no
        // new column.
        const providerUnread = stateOf(order.refundStatus) === "unverified";
        // The refusal the provider actually gave, from the column that carries both. The stamp above
        // cannot answer this: it is written by a refused send and null everywhere else, so a refused
        // CHECK used to fall through this gate entirely and the row shipped with no note - which the
        // queue's client reads as "the provider could not send this refund", a send that never
        // happened. Null here means no refusal, which is why the row keeps the ordinary sentence.
        const providerRefusedCheck = refundRefusalKindOf(order as any) === "refused_check";
        const needsProviderCheck =
          driftUnattributed || providerRefused || providerRefusedCheck || providerUnread;
        // A person's own priced figure on a row with no status: the shape `clearUnattributedRefund`
        // writes. Admitted here so the row the fifth arm lists offers a control the route will
        // take - the same predicate the settle route gates on, spelled once on each side because
        // the queue cannot import from the route's handler.
        const personPriced =
          stateOf(order.refundStatus) === "" &&
          (order as { refundOwedSource?: string | null }).refundOwedSource === "person" &&
          Math.round(Number(order.refundOwedMinor ?? 0)) > 0;
        // The gate is the drift mark alone, on purpose. `canAct` decides whether a button appears,
        // and the only control that resolves a refused row is the settle one - so gating it here
        // would take the button away and leave the row with nothing to press, because the
        // confirm-provider control is gated on `canAct` too. The warning goes on the row; taking
        // the action away needs a route that reads the provider before it pays, and
        // `settleManualOrderRefund` does that read for "unverified" rows only. A person-priced row
        // carries no drift mark (the writer clears it), so it passes this gate on its own merits.
        const canAct = !disputeBlock.blocked && !driftUnattributed &&
          (personPriced ||
            stateOf(order.refundStatus) === "manual" ||
            (stateOf(order.refundStatus) === "pending" &&
              Number(order.refundAttempts ?? 0) >= REFUND_QUEUE_STUCK_ATTEMPTS) ||
            // An unverified refund is settleable from here, and only with a provider to read:
            // the route refuses a row with no payment intent because there is nothing to ask,
            // so the queue does not offer a control the route would refuse.
            (stateOf(order.refundStatus) === "unverified" && Boolean(paymentIntentId)));
        const refundPriceMissing = canAct && refundPayoutPrice(order).kind === "unpriced";
        const canSettle = canAct && !refundPriceMissing;
        // A row the provider has already refused does not offer the check again. `providerRefused`
        // is the stamp #2660 writes, and it is the one thing `hasRefundProviderToConfirm` never
        // reads: that predicate asks whether a provider exists, which is still true on a row the
        // provider has answered for good. Asking again cannot change the answer, so the control
        // goes; the row keeps its warning, and the note it keeps says what the person has to do
        // instead - read what the provider objected to before paying by hand, which is the
        // send-refusal sentence this arm prints. The control is withheld for the reason above and
        // not for the note's sake: the note sends a person to the objection, not to the provider
        // again.
        const canConfirmProvider =
          canAct &&
          !providerRefused &&
          !providerRefusedCheck &&
          hasRefundProviderToConfirm(order.paymentMethod, paymentIntentId);
        // One fact, read once, used by the control and by the sentence that explains it. The
        // order's own case first, because that is the order the row displays; a case elsewhere on
        // the payment when it has none, because that is still the door that ends this state - and
        // only when the payment carries exactly one, because two of them are a choice this row
        // cannot make. The order number travels with the case and not with the row: the figure a
        // person types is bounded by the total of the order the case belongs to, so the screen has
        // to name the order it will be measured against, or the refusal is a number with no order
        // in it.
        const casesOnThePayment = casesOnDriftedPayment.get(String(paymentIntentId ?? "")) ?? [];
        const caseElsewhere = order.openCaseId
          ? null
          : casesOnThePayment.length === 1
            ? casesOnThePayment[0]
            : null;
        const rowOpenCaseId = order.openCaseId ?? caseElsewhere?.caseId ?? null;
        const rowOpenCaseOrderNumber = order.openCaseId
          ? ((order as any).orderNumber ?? null)
          : caseElsewhere?.orderNumber ?? null;
        // The state where the row must not choose: the payment carries more than one case and this
        // order carries none of them.
        const paymentCasesAreSeveral = !order.openCaseId && casesOnThePayment.length > 1;
        return {
        ...order,
        handPayoutBlocked: disputeBlock.blocked
          ? listedAfterLoss
            ? REFUND_QUEUE_LISTED_AFTER_LOSS_NOTE
            : disputeBlock.message
          : null,
        // Lost or merely open: the row says which, because only one of the two
        // means the money has actually gone back.
        handPayoutBlockedLost: disputeBlock.blocked ? disputeBlock.lost : null,
        // Which job this row is, as a field rather than as a sentence. "manual" has
        // three writers and they are not one job: the COD dispute path, where no
        // provider refund was ever attempted because the money went as cash; the
        // refund webhook parking a row whose state it could not read; and the day-later
        // sweep parking a card refund it could not confirm. Only the cash one is work a
        // person does by hand. The other two are both "find out what the provider did,
        // then record it", and a row that says "pay the buyer by hand" over money the
        // provider may already have refunded is a money risk rather than a wording one.
        // The rail is the split the settle route itself makes, so it is the same
        // question asked in the same place (row 905).
        // Row 1298: the row whose loss is recorded and whose retries are spent has one job left, and
        // it is not a payout. Its kind is its own so the screen asks the right question and the route
        // reads the right confirmation - the figure the bank took, named by the person.
        settleKind: listedAfterLoss
          ? "close_chargeback_loss"
          : canSettle
          ? personPriced
            ? "settle_person_priced"
            : stateOf(order.refundStatus) === "unverified"
            ? "confirm_provider_first"
            : stateOf(order.refundStatus) === "manual"
            ? isCashOnDeliveryOrder(order.paymentMethod)
              ? "pay_by_hand"
              : "confirm_provider_first"
            : stateOf(order.refundStatus) === "pending" &&
                Number(order.refundAttempts ?? 0) >= REFUND_QUEUE_STUCK_ATTEMPTS
              ? "confirm_provider_first"
              : null
          : null,
        // A new payout requires a recorded price. Recording a provider refund already sent does not.
        // The close arm is not a payout at all, so it is offered without one: the row's price is the
        // cap it no longer has, and what closes it is the loss the person names.
        // Why this row offers no control, when it offers none for a reason a person would otherwise
        // have to guess. Null on every row that has something to press.
        noActionReason: lossRecordedWithoutRefund ? REFUND_QUEUE_LOSS_RECORDED_NO_ACTION_NOTE : null,
        // The close arm offers its control only when the route will take it. `canAct` already
        // withholds every control on a drift-marked row, and `|| listedAfterLoss` used to put this
        // one back: the loss is a fact about the dispute and says nothing about the mark, so a row
        // carrying both was handed a button whose only outcome is the unattributed 409 the route
        // raises before it reads the loss. A row the provider must be read on first has its own
        // sentence saying what to do, and it is not "press this".
        canSettle: canSettle || (listedAfterLoss && !needsProviderCheck),
        canConfirmProvider,
        // The figure the person has to name to close the row, and the only figure the route accepts.
        chargebackLossMinor: listedAfterLoss
          ? Math.max(0, Math.round(Number((order as { chargebackLostMinor?: number | null }).chargebackLostMinor ?? 0)))
          : null,
        // What this close will not send, priced by the same function the route pays from. The row
        // says the three figures before the press, because the sentence it used to carry said
        // "nothing is owed" on a row where the bank took part of the payment - the person deciding
        // read a denial of the debt and only learned the figure afterwards, from the close note.
        chargebackCloseFigures: listedAfterLoss ? chargebackCloseFiguresOf(order as any) : null,
        refundPriceMissing,
        // True when the row is here because a case owns the refund rather than
        // because of what the order says. A row that reads "refunded" and is
        // still owed money is exactly that case: the provider paid, the case was
        // decided by hand, and only the case route can close it.
        settleThroughCase: caseOrderIds.includes(order.id),
        // The case sweep's clock, when it has run out: a decided case whose hand payout
        // nothing has recorded. Null on every row still inside its day and on every row
        // with no case behind it, which is what keeps this from becoming a second status.
        handPayoutOverdueAt: handPayoutOverdueByOrder.get(String(order.id)) ?? null,
        // Why the sweep can never freeze this order's open case, when it cannot: `order_cancelled`
        // or `order_missing`. Null on every other row, so the screen's sentence arms stay as they
        // were.
        freezeRefusedReason: freezeRefusedByOrder.get(String(order.id)) ?? null,
        // The control on a capless row posts to the order's open case, and it renders only where
        // that case and the unattributed mark are both there - so the row cannot offer an action
        // the route would refuse with a 404 or a 409.
        openCaseId: rowOpenCaseId,
        // The order the case above belongs to, which is the order the clear route will price a
        // figure against. Null when there is no case to hand over, and the row then offers no
        // control.
        openCaseOrderNumber: rowOpenCaseOrderNumber,
        // The row is here because the provider and the record disagree about the money, not because
        // a refund is waiting to be sent. The screen says which, so a person does not pay a row that
        // has to be checked at the provider first.
        needsProviderCheck,
        // The words come from here, not from the screen: both case routes already refuse this mark
        // with this sentence (case-decision.ts:448, :928, :1622), and a queue that composed its own
        // would give one state two vocabularies. The same shape as handPayoutBlocked above.
        // Both sentences when both facts hold, action first and state second. They answer different
        // questions - what to do before sending anything, and what is wrong with the row - and on a
        // row that is drift-marked AND provider-refused the second is the reason to look harder, so
        // picking one would drop a warning on the row that has most to answer for. One string
        // rather than a list: the screen prints it as the row's reason, and a list would change the
        // payload shape for a field that has one reader.
        providerCheckNote: [
          // The fact that governs the controls first. On a drift-marked row the queue offers no
          // settle control at all, so its sentence cannot sit under one that tells a person what to
          // do before paying by hand. Then the sentence follows the case the row hands over, because
          // the instruction to clear the mark "on the order's case" is only true where there is one:
          // the row takes its own order's open case, or the payment's when that is the only one, and
          // names the several-cases state when the payment carries more than one - those are
          // different doors with different arithmetic, and a row that picked one would be guessing
          // about money.
          driftUnattributed
            ? paymentCasesAreSeveral
              ? ORDER_REFUND_UNATTRIBUTED_MESSAGE_SEVERAL_CASES
              : caseElsewhere
                ? orderRefundUnattributedElsewhereCaseMessage(rowOpenCaseOrderNumber)
                : orderRefundUnattributedMessage(rowOpenCaseId)
            : null,
          // Then the provider. One sentence for both refusals, and the row now says which one it
          // was: `refundRefusalKind` carries `refused_check` or `refused_send`, written by the two
          // arms of the cancel door. The sentence is deliberately the same for both - it names the
          // check and the send and sends the person to the dashboard, because that is the wording
          // true of either, and the choice between them is not one a person reading a queue row
          // should have to make from prose. What the column decides is that the sentence appears at
          // all: without it a refused check fell past this arm to the client's "could not send this
          // refund", which is a send that never happened.
          providerRefusedCheck
            ? REFUND_PROVIDER_REFUSED_NOTE
            : providerRefused
              ? PROVIDER_REFUSED_REFUND_OPERATOR_LINE
            : providerUnread
              ? REFUND_PROVIDER_UNREAD_NOTE
              : null,
        ]
          .filter(Boolean)
          .join(" ") || null,
        // Whether this order has any history on record, which the row cannot tell from anything else
        // it carries. An order created through the app always writes order_placed, so a row with no
        // events at all did not come through the app - a seed, a hand insert or a restored dump. The
        // queue still shows it, because hiding a row that holds money is the worse failure, and the
        // marker tells the person this is not a row the system can account for.
        //
        // null is "could not tell": the presence read failed, and the screen says that rather than
        // letting the row look ordinary.
        historyMissing: ordersWithHistory === null ? null : !ordersWithHistory.has(String(order.id)),
        };
      }),
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      total,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Write the refund record priced from the row as it is now, not as it was when the
 * route read it.
 *
 * A route reads the order, decides what to refund, and asks the provider. That call
 * takes seconds, and the provider's own webhook can settle money on this row while it
 * is in flight. The figures this record is built from move with it: what the order has
 * already committed, and the marker the cap is measured from. Priced from the read at
 * the top of the route, the cap counts money that has already gone back, so the buyer
 * is told more is owed than is, and the next writer caps against a stale base
 * (row 1300, row 1597).
 *
 * So the row is re-read here, the record is priced from that read, and the write is
 * pinned to it - the status and both amounts, the same way the hand-settlement write
 * below pins its own. Two answers mean the record is not this route's to write, and
 * both come back as "not recorded", which the caller already treats as money that
 * moved and the order does not say so:
 *
 * - "settled-elsewhere": the row records a settled refund. The provider's answer is
 *   not a reason to overwrite money somebody else already recorded; a person reads
 *   the two answers and decides which is true.
 * - "moved": the row changed between this read and this write, so the figures this
 *   record was priced from are no longer the row's.
 */
// Exported for one case: the refusal's sentence names the state this function's re-read found, and
// the only way to hold that is to drive the function. Nothing else imports it.
export const recordRefundOnOrder = async (
  orderId: string,
  carried: { refundedMinor?: number | null; refundSettledMinor?: number | null },
  data: (figures: { refundedMinor: number; refundSettledMinor: number }) => Record<string, unknown>,
  client: Pick<typeof prisma, "orders"> = prisma,
  // The same fact, in the order's log. Named by the caller that has one to record, because
  // the two are one claim rather than two writes: the row's columns and its log describe the
  // same refund, and a route that wrote the columns alone left every reader that folds the
  // log saying nothing had come back.
  //
  // A builder rather than a document, because the amount such an event carries is priced from
  // the same read the columns are priced from - the figures below, not the ones the route read
  // at the top of the request. An event built at the call site would be a second instant, and
  // the log and the column could then commit two different amounts (row 1300).
  event?: (figures: { refundedMinor: number; refundSettledMinor: number }) => OrderEventInput | undefined,
  // What the re-read found, handed back to a caller that has to explain the refusal. "settled-elsewhere"
  // is the answer for three different states, and the sentence an admin reads names which one, so the
  // caller cannot reconstruct it from the return value alone - and must not re-read the row to guess,
  // which would be a second instant and could name a different state than the one that refused.
  saw?: { status: string | null },
): Promise<"recorded" | "settled-elsewhere" | "moved"> => {
  // Re-read here, inside this call and AFTER anything that already wrote the row, because the claim
  // below binds the status it finds: an arm that hands this a status read before its provider call
  // would pin a stale value, and the write it needs would refuse itself - the money moving with
  // nothing recorded. Three arms now write the refund obligation before they send, so this re-read
  // is what lets their record still land. Do not replace it with a status the caller passed.
  const asRead = await client.orders
    .findUnique({
      where: { id: orderId },
      select: { refundStatus: true, refundedMinor: true, refundSettledMinor: true },
    })
    .catch(() => null);
  const statusAsRead = asRead ? (asRead.refundStatus ?? null) : null;
  if (saw) saw.status = statusAsRead;
  // The states that mean this money is already somebody else's answer, from the
  // refund vocabulary in packages/utils/order-status.ts: "refunded" is money back,
  // "disputed" is the bank's decision about the same money, and "manual_pending" is a
  // case that has recorded the amount it is about to pay. None of them is a row this
  // write may price again.
  if (statusAsRead === "refunded" || statusAsRead === "disputed" || statusAsRead === "manual_pending") {
    return "settled-elsewhere";
  }
  // A read that failed is not a reason to leave the record unwritten: the carried
  // figures are the ones the route already decided on, and the write is pinned to
  // them, so a row that moved still refuses it.
  const refundedAsRead = asRead ? (asRead.refundedMinor ?? null) : (carried.refundedMinor ?? null);
  const baseAsRead = asRead ? (asRead.refundSettledMinor ?? null) : (carried.refundSettledMinor ?? null);
  const figures = {
    refundedMinor: Math.round(Number(refundedAsRead ?? 0)),
    refundSettledMinor: Math.round(Number(baseAsRead ?? 0)),
  };
  const projection = {
    // The where is exported from order-refund-record.ts so its shape can be asserted
    // without a database: the status as it was read, bound even when the row has none,
    // and the two figures the record below is priced from.
    where: refundRecordWhere({
      orderId,
      statusAsRead,
      refundedMinor: refundedAsRead,
      refundSettledMinor: baseAsRead,
    }),
    data: data(figures),
  };
  // With an event to record, the append owns the claim: `recordOrderEventIn` writes the
  // columns and the event in one transaction under the same where, so a row that moved
  // writes neither and a row that did not writes both. Without one this is the write it
  // has always been.
  // A builder that answers undefined says nothing moved, and nothing is appended: a movement of
  // zero is not a fact the log can carry (recordRefundMovementIn's own rule). The columns are still
  // written, because a status write is not a movement.
  const fact = event ? event(figures) : null;
  const written = fact
    ? await recordOrderEventIn(client, fact, projection)
    : await client.orders.updateMany(projection);
  return Number(written?.count ?? 0) === 1 ? "recorded" : "moved";
};

// A person paid the buyer, so the row leaves the queue.
//
// The queue holds two kinds of order: the ones a case owns (a cash decision that
// is still "manual_pending", settled through the case's own route) and the ones
// no case owns, which the reconciliation job marked "manual" after the provider
// refused. Nothing could clear the second kind, so the list only ever grew. This
// is that clear.
//
// It is the same settlement the case route records, for the orders that have no
// case: the order's status flips and a cod_settlement ledger row is written in
// one transaction, so a hand payout is traceable whichever route recorded it.
// "manual" is always accepted. "manual_pending" is a case decision's own state:
// settling it here would flip the order and leave the case waiting with no
// ledger row, so that one is refused and sent to the case route.
//
// "pending" is accepted only when the reconciliation job has stopped retrying it
// (attempt 4 is the last one that gets a backoff).
//
// Either way, nothing is recorded before asking the provider, on any row that
// carries a payment intent: "pending" means the provider took the refund and has
// not settled it, so the ordinary case is that the money is already on its way,
// and a "manual" row can be the same refund a day later - the sweep flips a
// pending refund it cannot confirm to "manual" without asking again. Recording a
// hand payout over a refund the provider sent, or may still send, pays the buyer
// twice.
//
// A payment the bank has taken back through a chargeback is the same answer from
// the other direction: the money is already with the buyer, so settling here pays
// them twice while the seller's wallet carries it once. That question is asked
// before any of the above, from handPayoutBlockedByDispute, and its refusal names
// the dispute instead of guessing what the bank decided.
/**
 * An admin says this order's refund left by hand and was never recorded here (row 1442).
 *
 * A cancelled order sits at `refundStatus: "pending"`, which is exactly the pair the
 * refund sweep selects, and the sweep issues unattended. If a person has already paid
 * the buyer by hand - cash out of a drawer, a transfer, anything the platform did not
 * send - then the sweep issuing is a second payment for one refund, and only the
 * provider-side one is on the record.
 *
 * The declaration is the fact that stops it. It is the only writer of the three columns,
 * and it refuses an order with no pending refund to be about: a declaration on an order
 * with nothing to issue would silence a future refund rather than a current one, which is
 * a worse state than the one this closes.
 */
export const declareHandPayoutUnrecorded = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = String(req.params.orderId || "");
    const adminId = String(req.admin?.id ?? req.user?.id ?? "");
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
    if (!orderId) return sendApiError(res, 400, "Which order?");
    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        refundStatus: true,
        handPayoutUnrecordedDeclaredAt: true,
      },
    });
    if (!order) return sendApiError(res, 404, "That order does not exist.");
    if (order.status !== "Cancelled" || stateOf(order.refundStatus) !== "pending") {
      return sendApiError(
        res,
        409,
        "This order has no pending refund to be about. A declaration here would silence a refund rather than a payout somebody already made."
      );
    }
    const now = new Date();
    // The claim is the absence of the declaration: two admins clicking at once both
    // find it unset, and only the first write records one.
    const written = await prisma.orders.updateMany({
      where: {
        id: orderId,
        status: "Cancelled",
        refundStatus: "pending",
        OR: [
          { handPayoutUnrecordedDeclaredAt: null },
          { handPayoutUnrecordedDeclaredAt: { isSet: false } },
        ],
      },
      data: {
        handPayoutUnrecordedDeclaredAt: now,
        handPayoutUnrecordedDeclaredBy: adminId || null,
        handPayoutUnrecordedNote: note || null,
      },
    });
    if (written?.count !== 1) {
      return sendApiError(
        res,
        409,
        "This order is not waiting on an unrecorded payout any more: it was settled, declared or moved. Reload the row before doing anything else."
      );
    }
    return res.status(200).json({ declared: true, declaredAt: now.toISOString() });
  } catch (error: any) {
    console.error("declare hand payout unrecorded failed", error);
    return sendApiError(res, 500, "The declaration could not be recorded. Nothing more was written; reload and try again.");
  }
};

/**
 * A whole number of minor units from a body field, or null.
 *
 * The chargeback-loss confirmation is a figure the person has to name, so it is parsed rather than
 * trusted: a string of digits is accepted because that is what a form posts, and anything else is
 * "no figure named" - which the route refuses rather than reading as zero.
 */
const wholeMinorOrNull = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
};

/**
 * The sentence a row closed on a recorded chargeback loss carries, and the person reads.
 *
 * `owedMinor` is what the row still showed owed when the close ran - the price less the loss. On a
 * loss that covers the row it is zero and the sentence says nothing about a remainder. On a loss that
 * does not, it names the figure: the row closes over money nobody is going to send, and the number
 * belongs in the record rather than only in the queue's arithmetic, so a person who later asks what
 * this close left behind reads it here instead of reconstructing it.
 */
export const chargebackLossClosedNote = (
  promisedMinor: number,
  lossMinor: number,
  notSentMinor: number,
): string => chargebackClosedOrderNote({ promisedMinor, lossMinor, notSentMinor });


// The copy moved to its own module when the close began telling the buyer the same thing the
// hand-settle path does: two controllers need one sentence, and a controller importing another
// controller to get it would pull the whole of orders.ts into the close's load path.
import { chargebackLossClosedBuyerCopy } from "../../utils/chargeback-buyer-copy";
export { chargebackLossClosedBuyerCopy };


export const settleManualOrderRefund = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = pathParam(req, "orderId");
    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        refundStatus: true,
        refundOwedMinor: true,
        total: true,
        refundedMinor: true,
        // The money that has actually gone back, which is what the amount a
        // person still has to send is measured against.
        refundSettledMinor: true,
        // The figure it stood at when this row's cap was written, so a reader can tell
        // money that settled since the cap from money that settled before it (row 1300).
        refundSettledBaseMinor: true,
        refundAttempts: true,
        // Who to tell once the money is back, and what rail it went back on.
        userId: true,
        // What the provider question needs: which rail, and which payment.
        paymentMethod: true,
        paymentIntentId: true,
        // The case the drift refusal is chosen by: it names "the order's case" only where this
        // order carries an open one. Read here rather than derived, because the sentence is the
        // only place a person learns which door the refusal leaves them.
        openCaseId: true,
        // Whether a chargeback stands between this order and a hand payout.
        needsReconciliationAt: true,
        reconciliationReason: true,
        reconciliationKind: true,
        chargebackLostAt: true,
        chargebackLostMinor: true,
        // Whether this row has already been closed on its loss. The close is the only writer.
        chargebackLossClosedAt: true,
        // Whether the payment carries a refund no order could account for. Without it this route
        // prices a payout on a row the queue refuses to offer a button for, and the comment above
        // canSettle would be a promise the route does not keep.
        refundUnattributedAt: true,
        // Where the figure above came from: the gate below admits a person-priced row with no
        // status, and this is half of what that shape is.
        refundOwedSource: true,
        // The number the buyer's notice prints, so the sentence names the order the way the order's
        // own page does.
        orderNumber: true,
      },
    });
    if (!order) return sendApiError(res, 404, "That order does not exist.");
    if (stateOf(order.refundStatus) === "manual_pending") {
      return sendApiError(
        res,
        409,
        "A case owns this refund. Settle it from the case, so the case and the ledger agree."
      );
    }
    // "pending" is settleable only once the reconciliation job has stopped
    // retrying it: REFUND_RETRY_BACKOFF_MS has four steps, so attempt 4 is the
    // last one that gets a backoff and nothing will send it after that.
    const stuckPending =
      stateOf(order.refundStatus) === "pending" &&
      Number(order.refundAttempts ?? 0) >= REFUND_QUEUE_STUCK_ATTEMPTS;
    // An unverified row is settleable, and only through a read this route performs itself: the
    // provider is asked below before any payout, and a payout happens only on the answer `none`.
    // The acknowledgement is the record that the person has looked - it is not permission to skip
    // the read, and the route refuses on every other answer whatever the body says. Without this
    // arm a refund nobody could read has no route out at all: the sweep asks for ever, the queue
    // does not list it, and a person who has checked the provider by hand cannot record it.
    // An unverified row is a refund nobody could read, so the read below is the whole of what makes
    // settling it safe. A row with no payment intent has no provider to ask - the read and both of
    // its refusals sit inside `if (couldHaveProviderRefund)` - so it would reach the payout with
    // nobody asked and an acknowledgement of nothing. No writer produces that row today; the
    // refusal is here so that the route cannot be the place a future writer finds out.
    if (stateOf(order.refundStatus) === "unverified" && !order.paymentIntentId) {
      return sendApiError(
        res,
        409,
        "This order has no payment provider to ask, so there is nothing to read and nothing to acknowledge: an unverified refund is one nobody could read, and this order has no provider to read it at."
      );
    }
    // A provider-only request asks a question; it does not pay. It sends no money, and on the one
    // answer that closes the row the provider has already sent it - so the acknowledgement, which
    // exists so that nobody records a payout without knowing the provider was unreadable, is not
    // what this request needs. It needs the read, and the gate below used to refuse it before the
    // read happened: on an unverified row the queue's "Check provider refund" control answered 409
    // every time, which made it dead on exactly the rows it exists for.
    //
    // Scoped to unverified because that is the only status the gate holds back and the queue offers
    // the check on: a manual row passes the gate already, and a pending row is the reconciliation
    // job's until its retries are spent.
    const providerOnly = req.body?.providerOnly === true;
    const providerOnlyRead = providerOnly && stateOf(order.refundStatus) === "unverified";
    const unverifiedAcknowledged =
      stateOf(order.refundStatus) === "unverified" && req.body?.acknowledgeUnverified === true;
    // A person's own priced figure on a row with no status, which is what `clearUnattributedRefund`
    // writes: the figure, the source and the cleared drift mark, and no status at all. Narrow on
    // purpose - the same three conditions the queue's fifth arm selects on - because every other
    // row carrying a person's figure carries a status with it, and those rows are settled by the
    // arms that already exist (a case's hand refund through the case route, a settled row by the
    // status it reads). Nothing else about this route changes: the dispute guard, the price, the
    // provider read and the reference all still apply below.
    const personPriced =
      stateOf(order.refundStatus) === "" &&
      (order as { refundOwedSource?: string | null }).refundOwedSource === "person" &&
      Math.round(Number(order.refundOwedMinor ?? 0)) > 0;
    if (
      stateOf(order.refundStatus) !== "manual" &&
      !stuckPending &&
      !unverifiedAcknowledged &&
      !providerOnlyRead &&
      !personPriced
    ) {
      return sendApiError(
        res,
        409,
        stateOf(order.refundStatus) === "pending"
          ? "The reconciliation job is still retrying this refund, so it is not a person's yet."
          : stateOf(order.refundStatus) === "unverified"
            ? UNVERIFIED_REFUND_PROVIDER_UNREADABLE
            : "This order has no refund waiting for a person, so there is nothing to settle."
      );
    }

    // The same question the case route asks, from one definition: a payment the bank
    // has taken back, or may still take back, must not also be paid by hand. Nothing
    // here reads the dispute, so without this a row whose payment is disputed is a
    // row this route settles - the buyer keeps the bank's reversal and is paid again.
    const disputeBlock = handPayoutBlockedByDispute(order as any);
    if (disputeBlock.blocked && !disputeBlock.lost) {
      return sendApiError(res, 409, disputeBlock.message);
    }
    // Row 1298. A recorded loss used to be a wall on this route and on the close at once: the close
    // needs a dispute stamp and recording the loss is what cleared it, so a row whose loss was
    // recorded had no exit a person could reach - it sat in the queue with nothing to send and no
    // control that would end it. The exit is this route, and the confirmation is the loss itself:
    // the request has to name the figure the order records, so it cannot be pressed by accident and
    // cannot be used on a row whose loss moved underneath it.
    let chargebackLossMinorAcknowledged = 0;
    if (disputeBlock.blocked && disputeBlock.lost) {
      const recordedLossMinor = Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0)));
      if (recordedLossMinor <= 0) {
        return sendApiError(
          res,
          409,
          "This order's payment was taken back through a chargeback, but the order records no figure for what the bank took, so there is nothing to confirm and nothing to close here. Read the amount from the dispute in the payment provider and record it before closing this row. Nothing was written."
        );
      }
      const namedLossMinor = wholeMinorOrNull(req.body?.chargebackLossMinor);
      if (namedLossMinor !== recordedLossMinor) {
        return sendApiError(
          res,
          409,
          `This order's payment was taken back through a chargeback: the bank returned ${formatEgp(recordedLossMinor / 100)} to the buyer, so no refund is sent from here and nothing is owed on this row. To close it, confirm the loss by sending chargebackLossMinor as ${recordedLossMinor} - the figure recorded on the order. Nothing was written.`
        );
      }
      // A close that can run twice is a close whose idempotency lives nowhere: the second press
      // rewrote the same fields and answered 200, which looked harmless and proved the route had no
      // notion of "already done". The stamp is the claim, and a stamped row is refused here.
      if ((order as { chargebackLossClosedAt?: Date | null }).chargebackLossClosedAt) {
        return sendApiError(
          res,
          409,
          "This row was already closed on the chargeback loss. Nothing was written, and there is nothing left to send or record on it."
        );
      }
      chargebackLossMinorAcknowledged = recordedLossMinor;
    }

    // The stamp the queue row is gated on, asked here so the button and the route cannot disagree.
    // A refund that could not be attributed to an order leaves no figure on this row that answers
    // "how much is still owed", and the provider probe below cannot answer it either: a refund list
    // that comes back short or paginated answers "none" on exactly the payment this stamp marks, and
    // "none" is the answer that lets a payout through. Same sentence as the case routes, one
    // situation.
    // The payment as well as the row: the stamp is a fact about the payment, and an order row that
    // has not been stamped yet must not let a payout through on the one route whose whole purpose
    // is to stop a second payout.
    if (
      (order as { refundUnattributedAt?: unknown }).refundUnattributedAt ||
      (await driftStampFor(prisma, (order as { paymentIntentId?: string | null }).paymentIntentId))
    ) {
      return sendApiError(res, 409, orderRefundUnattributedMessage(order.openCaseId));
    }

    // What the provider said, for the log line that records the hand payout: a
    // cash refund never asked, and the answer is what allowed or refused this one.
    let probeAnswer = "";
    // Set when a chargeback appears between the guard above and the payout
    // transaction. The guard is a read outside; this is the same question asked
    // again on the row inside, where a conflicting write aborts the commit.
    let disputeInside: string | null = null;
    const disputeAtCommit = async (tx: Prisma.TransactionClient): Promise<boolean> => {
      const fresh = await tx.orders.findUnique({
        where: { id: orderId },
        select: {
          needsReconciliationAt: true,
          reconciliationReason: true,
          reconciliationKind: true,
          chargebackLostAt: true,
          chargebackLostMinor: true,
        },
      });
      // The drift is the same question as the dispute one and is asked here for the same reason:
      // the guard above reads the payment outside this transaction, and a drift that lands between
      // the two would be paid over on the one route whose whole purpose is to stop a second payout.
      // The case route reads tx.payment_drifts inside its own transaction; this is that shape.
      if (await driftStampFor(tx, (order as { paymentIntentId?: string | null }).paymentIntentId)) {
        disputeInside = orderRefundUnattributedMessage(order.openCaseId);
        return true;
      }
      const blocked = handPayoutBlockedByDispute(fresh ?? {});
      if (!blocked.blocked) return false;
      // Row 1298: the close arm is the one request this question may answer "not blocked" for, and
      // only while the loss the person named is still the loss on the row. A loss that moved between
      // the read and this write is a different row, and the confirmation named the old figure.
      if (
        blocked.lost &&
        chargebackLossMinorAcknowledged > 0 &&
        Math.max(0, Math.round(Number(fresh?.chargebackLostMinor ?? 0))) === chargebackLossMinorAcknowledged
      ) {
        return false;
      }
      disputeInside = blocked.message;
      return true;
    };
    // Any row that could have a refund at the provider, not only a pending one.
    // The sweep flips an unconfirmed pending refund to "manual" after a day
    // (REFUND_MANUAL_AFTER_MS) without asking the provider again, so a manual row
    // can be exactly the refund that step 1 could not read. The question and its
    // three answers are the same for both statuses.
    if (providerOnly && !hasRefundProviderToConfirm(order.paymentMethod, order.paymentIntentId)) {
      return sendApiError(res, 409, "This order has no payment provider refund to check. Nothing was written.");
    }
    const couldHaveProviderRefund = Boolean(order.paymentIntentId);
    if (couldHaveProviderRefund) {
      // Four answers, not three. "A refund is live at the provider" counts one
      // it has accepted but not paid out, and recording that as refunded closed a
      // row that could still fail - while this route's own confirm copy warns
      // that the provider may still be sending it.
      //
      // Read-only by construction: this function has no repair path, so the click
      // that records a hand payout cannot send a refund. The old check had to be
      // told not to, because left on it issued a fresh refund for an intent whose
      // attempts had all failed - real money, no ledger row, on exactly the rows
      // this question exists for.
      const { refundAtProvider } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
      let providerState: "succeeded" | "inflight" | "none" | "unknown" = "unknown";
      // The provider's own ids for the refunds that answer was decided from. They ride the
      // raise below, so a refund the provider later fails can take its money back off the
      // marker instead of staying counted as settled for ever.
      let providerRefundIds: string[] = [];
      try {
        const reading = await refundAtProvider({
          id: order.id,
          paymentMethod: order.paymentMethod,
          paymentIntentId: order.paymentIntentId,
          total: order.total,
        });
        providerState = reading.state;
        providerRefundIds = reading.refundIds;
      } catch {
        // Unknown is not "no": nothing is recorded on a guess.
        providerState = "unknown";
      }
      if (providerState === "succeeded") {
        // The money did move and only the status write was lost. Record that,
        // rather than a second payout for the same refund.
        //
        // The amount is raised, never assigned. What an order has already refunded
        // can be more than its own total - a case decision records what the
        // provider actually paid - and the figure written here used to be computed
        // from a read taken before the provider round trip, so it took that record
        // down to the total and left the order reading as less refunded than the
        // money that moved. raiseRefundedMinorToTotal re-reads inside the
        // transaction and adds only the difference; the status keeps its guard.
        //
        // What the record holds as refunded once this write lands, carried out of the
        // transaction because the answer below reports it. Row 1371: the answer used
        // to report the order's total there, and the two are different figures on a
        // row whose record is ahead of the total - a case decision writes what the
        // provider actually paid, which can be more than the order was charged.
        const settled = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
          if (await disputeAtCommit(tx)) return null;
          const raised = await raiseRefundedMinorToTotal({
            tx,
            orderId,
            totalMinor: orderTotalMinor(order.total),
            // The provider answered for this order's own total, so that is the cumulative here.
            paymentIntentId: order.paymentIntentId ?? null,
            guard: { refundStatus: order.refundStatus as string },
            refundIds: providerRefundIds,
          });
          if (!raised.ok) return null;
          const marked = await tx.orders.updateMany({
            // The status it read: a sweep that moved the row meanwhile loses here.
            where: { id: orderId, refundStatus: order.refundStatus as string },
            data: {
              refundStatus: "refunded",
              refundOwedMinor: null,
              refundSettledBaseMinor: null,
              refundNote: null,
            },
          });
          if (marked.count !== 1) return null;
          // The reversal commits with the status: the refund reservation hold stops at this
          // commit and the debit that replaces it lands at the same one. Outside it the shop
          // reads the seller's share as available for as long as the writer takes.
          await syncSellerLedgerInTransaction(orderId, tx);
          return { refundedTotal: raised.refundedTotal };
        });
        if (disputeInside) return sendApiError(res, 409, disputeInside);
        if (!settled) {
          // Someone else settled or moved the row between the read and the write.
          // Nothing was written and nothing is announced: the row's new state is
          // the one that owns the notice, and this click did not create it.
          return sendApiError(
            res,
            409,
            "This order's refund changed while you were looking at it, so nothing was written. Reload the queue."
          );
        }
        // The money is back, and this is the write that knows it. The seller's
        // wallet owes the reversal now: leaving it to a sweep would leave the
        // seller reading a balance that still counts money the buyer has back.
        await syncSellerLedgerQuietly(order.id, logger);
        logger.info(
          `[refund-queue] Order ${order.id}: the provider had already refunded it, so it was marked refunded instead of recording a hand payout.`
        );
        // The buyer is told here because this is where the money is known to be
        // back. The webhook used to announce a refund the moment Stripe created it,
        // which told buyers their money had returned while the refund could still
        // fail; it now stays quiet until the refunds are settled, and a paid order
        // whose refund settles on its own waits in the queue for a person. This is
        // that person's click, so this is the announcement - once, on the write that
        // landed, with the words the rest of the product uses.
        try {
          if (order.userId) {
            // moneyBack: the provider answered that it had already refunded this order, which
            // is the settlement itself. This notice is the one place that knows the money is back.
            const copy = buyerRefundCopy.refunded({
              lead: `Order ${order.id} was refunded`,
              scope: "order",
              method: "card",
              moneyBack: true,
            });
            await prisma.notifications.create({
              data: {
                title: copy.title,
                message: copy.message,
                creatorId: order.userId,
                receiverId: order.userId,
                redirect_link: `/order/${order.id}`,
              },
            });
          }
        } catch (notifyError) {
          // The refund is recorded; a notice that failed is not a reason to report
          // the settlement as failed and have a person click again.
          logger.error(
            `Could not tell user ${order.userId} that order ${order.id} was refunded: ${(notifyError as Error)?.message}`
          );
        }
        return res.status(200).json({
          settled: true,
          providerRefund: true,
          // The money that has gone back, as this write left the order's record - not
          // the order's total, which the field used to carry (row 1371). On a record
          // ahead of the total the total is less than what the provider paid, and on an
          // order with no total it is zero while the refund was real. What the provider
          // sent back is not in the four-state answer this arm was reached from, so the
          // record's own figure is the one figure here that is not invented.
          amountMinor: settled.refundedTotal,
        });
      }
      if (providerState === "inflight") {
        // The provider has this refund and has not paid it out. It can still
        // fail, so the row is not closed and no payout is recorded over it: it
        // stays in the queue, which is what the confirm copy already told the
        // person clicking.
        return sendApiError(
          res,
          409,
          "The payment provider has this refund and has not paid it out yet, so nothing was written. It may still be sending it: check the provider, then settle this row or leave it to them."
        );
      }
      if (providerState !== "none") {
        // The row this refuses is the one nobody could read. On an unverified row the sweep keeps
        // asking, so the person is told to leave it there rather than to settle it themselves -
        // which is what the escalation's own notice says it will do.
        return sendApiError(
          res,
          409,
          stateOf(order.refundStatus) === "unverified"
            ? "The payment provider's state for this refund could not be read, so nothing was written. The reconciliation job keeps asking the provider; leave the row to it and check again when the provider answers."
            : "The payment provider's state for this refund could not be read, so nothing was written. It may still be sending this refund: check the provider, then settle this row or leave it to them."
        );
      }
      probeAnswer = ", after the payment provider reported no refund on this order";
    }

    // A provider-only request asks one question - did the provider send this refund - and the probe
    // above has already answered it. It is answered here, before any payout is priced, because the
    // price is an input a payout needs and not a fact this request is about: a row carrying no
    // recorded figure used to reach REFUND_AMOUNT_NOT_RECORDED first, so a person pressing "Check
    // provider refund" was told their payout amount was missing, about a payout they were not making.
    // A read-only question is not gated on the inputs a write would need.
    if (providerOnly) {
      return sendApiError(res, 409, "The provider did not send this refund. No payout was sent or recorded.");
    }

    // A hand payout uses the same recorded price as the sweep. The order total does not prove a debt.
    const price = refundPayoutPrice(order);
    const pricedOwedMinor = price.owedMinor;
    if (pricedOwedMinor === null) {
      return sendApiError(
        res,
        REFUND_AMOUNT_NOT_RECORDED.code,
        REFUND_AMOUNT_NOT_RECORDED.message,
        { reason: REFUND_AMOUNT_NOT_RECORDED.reason },
      );
    }
    // What a person may still send on this row: the figure the record owes, less the loss the bank
    // already took back. On the ordinary row the loss is zero and this is the price unchanged; on a
    // row whose loss covers what was owed it is zero, and zero is what closes the row without a
    // payout - the arm below that already records nothing, writes no ledger row and sends no notice.
    const owedMinor = Math.max(0, pricedOwedMinor - chargebackLossMinorAcknowledged);
    // The arm this request takes, decided once: a row whose loss is recorded closes on that loss and
    // nothing is sent, WHATEVER the bank took.
    //
    // It used to require `owedMinor === 0`, so a row where the bank took less than the order promised
    // did not close - it fell through to the hand-payout arm below and paid the remainder. That is the
    // behaviour the owner decided against: the remainder is between the buyer and their bank, and this
    // route sends nothing on a lost chargeback. So the condition is the recorded loss alone, and every
    // payout gate below carries `!closesAsChargebackLoss` to keep the paying arm unreachable from here.
    const closesAsChargebackLoss = chargebackLossMinorAcknowledged > 0;
    // Row 1442. This is the route a person uses after they have already sent the
    // money, and the reference is the only thing on the record that ties the ledger
    // row to that transfer. Refused before anything is written, and only on the arm
    // that records a payout: the arm above that finds the provider already refunded
    // sends no money of ours and needs no reference from the person clicking.
    const reference = handPayoutReference(req.body?.reference);
    if (owedMinor > 0 && !closesAsChargebackLoss && !reference) {
      return sendApiError(
        res,
        HAND_PAYOUT_REFERENCE_REQUIRED.code,
        HAND_PAYOUT_REFERENCE_REQUIRED.message,
        { reason: HAND_PAYOUT_REFERENCE_REQUIRED.reason }
      );
    }
    // What has gone back once this payout lands: what a person sends now plus what
    // the marker already says went back. Computed here, before the write, because the
    // marker below is written from the same two figures.
    const goneBackMinor =
      owedMinor + Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
    // Every figure the payout above was priced from, as this request read it, pinned
    // into the write's own filter (rows 1303 and 1444). The status alone is not enough:
    // a partial provider refund raises the marker and leaves the status where it is, so
    // the price read before the provider round trip above would be paid over money that
    // has already gone back. Pinned, that write refuses instead, and the admin re-reads
    // a row whose price is the money that is actually still owed.
    const pricedAsRead = [
      sameNumberAsRead("refundOwedMinor", order.refundOwedMinor),
      sameNumberAsRead("refundSettledMinor", order.refundSettledMinor),
      sameNumberAsRead("refundSettledBaseMinor", order.refundSettledBaseMinor),
      ...(price.kind === "commitment"
        ? [sameNumberAsRead("refundedMinor", order.refundedMinor)]
        : []),
    ];

    let wrote = false;
    try {
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        if (await disputeAtCommit(tx)) return;
        // The figures read above are the guard: two admins clicking at once both see
        // "manual", and only the first write finds it still there.
        const settled = await tx.orders.updateMany({
          // The status it read, so a row that moved (a live pending refund the
          // job settled meanwhile) is left alone - and the three figures the payout
          // was priced from, so a settlement that lands without moving the status
          // cannot be paid at a price taken before it.
          where: {
            id: orderId,
            // The status guard is the row's own status, except on a person-priced row, which has
            // none: the writer that put the figure there writes no `refundStatus`, so the guard
            // is the column's ABSENCE plus the source the figure came from. Measured on the
            // adapter: `{ refundStatus: null }` matches an explicit null and not an absent
            // column - so the status clause this write used would have matched nothing on the
            // row the queue now offers, and the payout would have answered 409 with no record.
            // `{ isSet: false }` is the missing-state predicate; `unset()` would admit an
            // explicit null as well and let this write close a row something else nulled.
            ...(personPriced
              ? {
                  refundOwedSource: "person",
                  AND: [
                    { refundStatus: { isSet: false } },
                    ...pricedAsRead,
                    ...(closesAsChargebackLoss ? [unset("chargebackLossClosedAt")] : []),
                  ],
                }
              : {
                  refundStatus: order.refundStatus as string,
                  // The claim on the close arm, in the write's own filter: two admins pressing at
                  // once both pass the read above, and only the first finds the row still
                  // unstamped. `unset` for the same reason as the queue's clause: a bare null
                  // never matches a row that has not carried the column, which is every row this
                  // close is for.
                  AND: closesAsChargebackLoss
                    ? [...pricedAsRead, unset("chargebackLossClosedAt")]
                    : pricedAsRead,
                }),
          },
          data: {
            // Row 1298: a row closed because the bank already returned the money keeps the refund
            // state it had. "refunded" would price it as a full refund on the seller's side -
            // netRevenueOf reads a refunded row carrying no amount as the whole order - while the
            // chargeback debit already carries what the bank took, so one payment would be debited
            // twice. The loss columns and the note below are what say this row is closed.
            refundStatus: closesAsChargebackLoss ? (order.refundStatus as string) : "refunded",
            // refundedMinor already carries the committed amount, written by
            // whichever path put this order in the queue. Adding it again here
            // would record one payout twice. Absent is not zero: the cancel path
            // queues a row with refundOwedMinor and no amount, because at pending
            // time nothing had gone back yet - so an absent amount is filled in
            // below, from what has gone back once this payout lands, and a present
            // one is left alone.

            // The cap and the base go together, and the base stays null here as a
            // decision rather than an omission. A base is the marker a cap was written
            // beside, so a reader can tell money that settled since the cap from money
            // that settled before it; clearing the cap leaves no committed decision for a
            // base to be a base of. Carrying the old one forward, or writing this row's
            // marker into it, would tell a later reader that a cap was written at a figure
            // no cap ever saw. A later cap sets its own base from the marker it reads.
            refundOwedMinor: null,
            refundSettledBaseMinor: null,
            refundNote: closesAsChargebackLoss
              ? chargebackLossClosedNote(pricedOwedMinor, chargebackLossMinorAcknowledged, owedMinor)
              : null,
            // The stamp, written by the only route that closes a row on its loss.
            ...(closesAsChargebackLoss ? { chargebackLossClosedAt: new Date() } : {}),
            // The money moved by hand, so the marker that says how much has moved records
            // it here, in the write that moves the status: raised by what this payout sent,
            // never assigned to the decision's figure, so a provider partial that landed
            // earlier is added to instead of replaced (row 1303). Nothing owed means no
            // money moved, and the stamp is left as it was.
            ...(owedMinor > 0 && !closesAsChargebackLoss
              ? settledMarkerFor({
                  currentMarker: order.refundSettledMinor ?? null,
                  statusBefore: order.refundStatus,
                  amountMovedMinor: owedMinor,
                  committedTotalAfterMinor: goneBackMinor,
                  now: new Date(),
                }).data
              : {}),
          },
        });
        if (settled.count !== 1) return;
        // Settling is the moment the money is known to have gone back, and this is
        // the only place that knows it, so it is the only place that may set the
        // amount - and only where the row has none. A cancellation-sourced row is
        // queued with `refundOwedMinor` and no `refundedMinor`; left absent, the
        // row reads as fully refunded to netRevenueOf and refuses every later case
        // with "already refunded". The absence is in the write's own filter, not
        // only in the value read above, so a refund another path recorded in
        // between is never overwritten.
        const amountMissing =
          order.refundedMinor === null || order.refundedMinor === undefined;
        // What has gone back once this payout lands: what a person sends now, or -
        // on the arm where there is nothing to send because the money is already
        // back - what the provider already settled. Filling this from the payout
        // alone wrote 0 on that arm, and a row reading "refunded" with 0 committed
        // is priced by netRevenueOf's first branch at the whole order: revenue on
        // the one row where the money went back. Computed with the marker above, from
        // the same read, so the two writes cannot disagree about what went back.
        // GUARD, not a fix for a reachable row. Owed plus settled is what has gone back
        // after this payout; max(owed, settled) undercounts it. The shape that shows the
        // difference (no refundedMinor, settled above zero) is unreachable through every
        // current writer, because each one sets refundedMinor in the same guarded write
        // that sets refundSettledMinor. It stays correct for a future writer that sets
        // the marker without the amount.
        // Not on the close arm: that row is not "refunded", so an amount written here would say
        // zero went back on a row whose money came back from the bank rather than from us.
        // The count is kept rather than dropped, because the fill is a rise in the order's committed
        // figure and the log has to be told about it below (row 3839): a miss means another writer
        // recorded the amount, and then that writer's event is the one that describes it.
        let filledCommittedMinor = 0;
        if (amountMissing && !closesAsChargebackLoss) {
          const filled = await tx.orders.updateMany({
            where: {
              id: orderId,
              OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }],
            },
            data: { refundedMinor: goneBackMinor },
          });
          if (filled.count === 1) filledCommittedMinor = goneBackMinor;
        }
        if (owedMinor > 0 && !closesAsChargebackLoss) {
          // The same row the case route writes for a hand payout, under this
          // order's own key so a retry cannot record the same payout twice.
          await tx.ledger_entries.create({
            data: {
              orderId,
              caseId: null,
              account: "platform",
              entryType: "cod_settlement",
              amountMinor: owedMinor,
              currency: "EGP",
              direction: LEDGER_DIRECTION.debit,
              reference: reference || null,
              // An auditor should be able to tell this payout from an ordinary manual settle
              // without reconstructing the provider call: an ordinary one pays a refund the system
              // could not send, and this one pays a row the system could not read and then read
              // itself, on this request. The memo is the record of that difference.
              ...(unverifiedAcknowledged
                ? {
                    memo: "Hand refund on a refund the provider could not be read for: the provider was read at settle time and reported no refund on this order.",
                  }
                : {}),
              idempotencyKey: `order-hand-refund-${orderId}-settled`,
            },
          });
        }
        // Row 3839: the order's own log hears about this money, in the transaction that moved it.
        //
        // The ARM, not the function: this is the hand-payout arm - the one the queue's
        // `pay_by_hand` and `confirm_provider_first` kinds both take - and it wrote the columns and
        // the ledger row and appended nothing. The sibling branch above, where the provider turns out
        // to have refunded the order already, does append: it reaches `raiseRefundedMinorToTotal`,
        // which records the movement it raises. A reader checking `settleManualOrderRefund` for an
        // appender will find that one and conclude this row is stale, so the two are named here.
        //
        // The case door appends both facts for one hand payout - the commitment, through
        // `recordRefundMovementIn`, and the settlement - and this arm is the same movement through a
        // different door. Without them the money is recorded twice (columns and ledger) and neither
        // is the order's history, which is the one place a buyer reads it; and the settlement is the
        // figure `scripts/order-events-replay.ts` compares against `refundSettledMinor`, so the nightly
        // run reported a correctly-behaving order as a contradiction every night.
        if (owedMinor > 0 && !closesAsChargebackLoss) {
          // The committed figure rises only where this write filled it. On the ordinary row the
          // amount was recorded by the writer that queued it, and its own event is the one that says
          // so - appending a second here would count the same money twice in the fold.
          await recordRefundMovementIn({
            tx,
            orderId,
            movementMinor: filledCommittedMinor,
            discriminator: `order-hand-refund-${orderId}-settled:committed`,
            actorType: "admin",
            actorId: req.user?.id ?? null,
          });
          // The settlement, with the figure that actually moved: the marker's increment, which is the
          // payout plus whatever a provider had already settled on this row, and not the payout alone.
          const settledInOrderLog = await recordOrderEventIn(
            tx,
            {
              orderId,
              kind: "refund_settled",
              actorType: "admin",
              actorId: req.user?.id ?? null,
              // The ledger row's own key, so one hand payout has one identity. A retry does not reach
              // this append at all: it meets the ledger's own idempotency key
              // (`order-hand-refund-<orderId>-settled`) first and takes the duplicate-key refusal
              // above. And if it somehow did, `recordOrderEventIn` answers 0 for a key its log already
              // holds, which the check below turns into a rollback - so this key is not a benign
              // no-op here, it is a second refusal.
              discriminator: `order-hand-refund-${orderId}-settled`,
              at: new Date(),
              data: {
                amountMinor: owedMinor,
                // Read off the marker this write leaves, against the order's total, rather than
                // assumed from the payout: a part payment must not fold to `refunded`.
                full:
                  orderTotalMinor(order.total) > 0 &&
                  goneBackMinor >= orderTotalMinor(order.total),
                // Nothing was agreed on a case here and no provider refund carries this money, so
                // both are null - the same shape the case door's settle uses for its own payout.
                caseId: null,
                refundKey: null,
              },
            },
            {
              // The claim: the row this event joins must still carry the status and the marker this
              // write set, so an event cannot describe a movement some other writer made. Inside one
              // transaction that is the row it just wrote, which is why a miss here means the write
              // above did not land or this event's key is already on the log - and a payout committed
              // with no record of it is the defect this append closes, so a miss throws rather than
              // returning 200.
              where: { id: orderId, refundStatus: "refunded", refundSettledMinor: goneBackMinor },
              data: {},
            },
          );
          if (settledInOrderLog.count !== 1) {
            throw new Error(
              "the order this hand payout belongs to could not take its refund event, so nothing was settled",
            );
          }
        }
        // The seller's reversal, in this commit: the reservation hold stops here and the
        // debit that replaces it is written here, so there is no window where the shop
        // reads the seller's share as available.
        // On the close arm nothing moved, so the refund reversal is not planned: the chargeback
        // debit the dispute handler wrote is the only ledger fact this payment has.
        await syncSellerLedgerInTransaction(orderId, tx, { refundSettled: !closesAsChargebackLoss });
        wrote = true;
      });
    } catch (error: any) {
      // Two admins settling at once both reach the ledger insert, and the second
      // hits the key. That is the guard doing its job, not a server failure: the
      // caller reads a refusal, not a 500 with the driver's message in it.
      if (isDuplicateKey(error)) {
        // Every unique key inside this transaction belongs to this payout, and there are three: the
        // ledger row's `order-hand-refund-<orderId>-settled`, and the two events keyed through
        // `recordRefundMovementIn` and `recordOrderEventIn` as `...-settled:committed` and
        // `...-settled`. So a duplicate here means the payout exists, whichever of the three raised
        // it.
        //
        // The reachable path is narrower than that, and the narrowness is worth stating because it is
        // the difference between a claim and a guess. Of the three, only the ledger row can raise:
        // `recordOrderEventOnly` asks `alreadyRecorded` first (`order-events.ts:700`) and answers
        // `count: 0` (`:701`) rather than raising, so a duplicate on an order event's key reaches the
        // route's own `count !== 1` throw and 500s instead of arriving here. And the one other unique
        // key this transaction can touch - `ledger_refusals` carries
        // `@@unique([orderId, movementKey, reason])` (`prisma/schema.prisma:2175`) - cannot raise
        // either, because `recordRefusal` catches its own duplicate and answers
        // (`seller-ledger-write.ts:302-307`). The seller sync upserts.
        //
        // `isDuplicateKey` itself is broader than the case it is put to here: any `P2002`, any
        // `E11000`, and a message arm that matches "unique constraint" or "duplicate key"
        // (`error-classification.ts:90`). That is the reason the sentence above is about what this
        // transaction writes rather than about what the classifier can tell apart - the classifier
        // says "a unique key was violated", and this comment says which keys there are to violate.
        return sendApiError(
          res,
          409,
          "This refund was settled a moment ago, by you or by another admin. Reload the queue."
        );
      }
      // A write conflict is a different fact and used to be answered with the sentence above. It
      // says this transaction lost a race on the row - the refund sweep raising the marker, the
      // case sweep stamping an overdue payout, a drift landing on this payment - and none of those
      // is a settlement. "Settled a moment ago" would tell a person the money went out on a press
      // that wrote nothing, and they would reload to find the row still there. The route already
      // says the true sentence for this condition: this is the same answer the provider-settled arm
      // gives, and the one `!wrote` below gives.
      if (isWriteConflict(error)) {
        return sendApiError(
          res,
          409,
          "This order's refund changed while you were looking at it, so nothing was written. Reload the queue."
        );
      }
      throw error;
    }

    if (disputeInside) return sendApiError(res, 409, disputeInside);
    if (!wrote) {
      return sendApiError(
        res,
        409,
        "This order's refund changed while you were looking at it, so nothing was written. Reload the queue."
      );
    }
    // The money went out by hand, so the seller's wallet owes the reversal now.
    // This arm used to write the status and return without it, which left the one
    // path with a coarse key also being the one path with no reversal at all.
    await syncSellerLedgerQuietly(orderId, logger, { refundSettled: !closesAsChargebackLoss });

    if (owedMinor === 0) {
      // Nothing was owed, so there is no payout to record. Said out loud rather
      // than left as a silent zero-amount ledger row.
      //
      // Not produced by any one writer today: a row reaches this arm only when
      // the whole refund has already moved while it still sits in the queue, and
      // every full-refund write in the tree moves the settled marker together
      // with the status "refunded", which the guard above refuses. The path that
      // could still produce it is a race, not a writer: the sweep flips an
      // unconfirmed pending row to "manual" (REFUND_MANUAL_AFTER_MS) without
      // re-reading the marker, so a settlement landing in that window leaves a
      // manual row whose marker is already the total. The arm is kept because the
      // arithmetic is the honest one either way, and because it is what stops the
      // buyer's notice below from claiming a hand payout of 0.00 the day it is.
      logger.warning(
        `Admin ${req.user?.id ?? "unknown"} settled order ${orderId} with nothing recorded as owed; no ledger row was written.`
      );
    }
    // The payout went out by hand and the buyer used to hear nothing at all: the
    // ledger row recorded the money, the person clicking got a 200, and the order
    // simply said refunded. Same module and voice as the provider-settled arm
    // above, with "cash" because this money was handed over, and the amount the
    // payout recorded rather than the order's total, so a partial settlement does
    // not read as a full one.
    try {
      // Nothing was sent, so there is nothing to tell the buyer: the refunded copy
      // carries the amount, and "Order X was refunded ... 0.00" is a false sentence
      // about money. The row still closes, and the ledger row and the order's own log are the record.
      // A row closed on its loss pays nobody, so the payout copy below would say "a refund of 0.00"
      // and the buyer would hear nothing about money the bank returned. The decision is that the
      // remainder is between the buyer and their bank, and a decision nobody is told is not one the
      // buyer can act on - so this arm says it, in the same channel the payout notice uses.
      if (order.userId && closesAsChargebackLoss) {
        const closedCopy = chargebackLossClosedBuyerCopy(owedMinor, order.orderNumber);
        await prisma.notifications.create({
          data: {
            title: closedCopy.title,
            message: closedCopy.message,
            creatorId: order.userId,
            receiverId: order.userId,
            redirect_link: `/order/${orderId}`,
          },
        });
      }
      if (order.userId && owedMinor > 0 && !closesAsChargebackLoss) {
        // moneyBack: a person recorded the handover, so the money is in the buyer's hand
        // rather than in flight.
        // One builder for one payout: the case route sends this same copy through
        // notifyBuyerHandPayoutRecorded, so the bell and the refunds surface cannot describe one
        // handover in two vocabularies. The scope is the order's, because nothing was agreed on a
        // case here, and the lead names the amount that was paid rather than saying the order was
        // refunded - a part payout is not a refunded order.
        const copy = handPayoutRecordedCopy({ amountMinor: owedMinor, scope: "order" });
        await prisma.notifications.create({
          data: {
            title: copy.title,
            message: copy.message,
            creatorId: order.userId,
            receiverId: order.userId,
            redirect_link: `/order/${orderId}`,
          },
        });
      }
    } catch (notifyError) {
      // The payout is recorded; a notice that failed is not a reason to report the
      // settlement as failed and have a person pay the buyer a second time.
      logger.error(
        `Could not tell user ${order.userId} that order ${orderId} was refunded by hand: ${(notifyError as Error)?.message}`
      );
    }
    logger.info(
      `Admin ${req.user?.id ?? "unknown"} marked order ${orderId} refunded by hand (${owedMinor} minor units)${probeAnswer}.`
    );
    return res.status(200).json({
      settled: true,
      // Zero on the close arm: nothing was sent, and the figure the row still showed owed is not a
      // payment. The remainder travels in the note and in `chargebackLossMinor` below, so a screen
      // reading this answer cannot read a remainder as money that went out.
      amountMinor: closesAsChargebackLoss ? 0 : owedMinor,
      // Row 1298: the answer says which of the two things happened, so a screen can tell a person
      // that nothing was sent rather than showing a settlement of zero.
      ...(closesAsChargebackLoss
        ? {
            closedAsChargebackLoss: true,
            chargebackLossMinor: chargebackLossMinorAcknowledged,
            message: chargebackLossClosedNote(pricedOwedMinor, chargebackLossMinorAcknowledged, owedMinor),
          }
        : {}),
    });
  } catch (error) {
    return next(error);
  }
};

// The toast the buyer sees when the cancel succeeds. It has to say the same
// thing as their notification: "Order cancelled successfully" on an order whose
// refund did not go through is the sentence that stops a person watching their
// money.
const cancelledMessage = (
  refund: BuyerRefundState,
  // The row, not just its id. The buyer's sentence names the order the way every other screen
  // does, and that needs the number: with the id alone `orderReferenceOf` prints the
  // six-character fragment, so this toast called the order `#F0F0F0` while the notification for
  // the same cancellation called it `ORD-1042`. Required, like `notifyCancellation`'s, so the
  // compiler holds the next caller that has a whole row and hands over only its id.
  order: { id: string; orderNumber: string | null },
  by: "buyer" | "operator" = "buyer",
  method: "cash" | "card" = "card",
  // The write that records the refund on the order failed. The money moved and the
  // row says nothing about it, so the buyer's sentence must not describe the refund
  // as done: a re-read returns the old status and nothing is tracking what they are
  // waiting for. The notification path already passes this to the same copy; the
  // toast was the one place that did not, so the screen said the money was back
  // while the row underneath said nothing had happened (row 599).
  unrecorded = false,
  // The same fact the notification carries: the provider could not be read, so the pending arm
  // must not tell the buyer the refund was accepted. The toast and the notice say one thing.
  unreadable = false,
): string =>
  buyerRefundCopy[refund]({
    orderId: order.id,
    orderNumber: order.orderNumber,
    by,
    method,
    unrecorded,
    unreadable,
    // The same fact the notification for this refund reads: the settle state is the provider's
    // own answer here, so "refunded" means the money went back.
    moneyBack: refund === "refunded",
  }).message;

// A cancellation that stands has to reach both sides, whichever way the refund
// went: the seller's dashboard, stock and payout all changed without a word
// from the buyer, and the buyer needs the truth about their money. Both notices
// used to be skipped on the branch where the refund could not be confirmed.
// "none" is a cash on delivery order: nothing was paid online, so the buyer must
// not be told a refund is being sorted out. "manual" is a card order whose
// refund did not go through and is now with a person, and it must not promise
// automatic checking: the reconcile job only scans "pending", so a "manual"
// order is never looked at again by any job.
// The refund record is a routing instruction, and an instruction with no money in it is not
// written. The order then says exactly what is true - cancelled, and nothing owed - which is a
// shape this door already produces for the lost-chargeback rail (order-cancel.ts:417). The queue
// selects on manual/manual_pending and the sweep on pending/unverified, so a null row is listed by
// neither, which is the intent: there is nothing in it to send or to retry. The note stays,
// because an admin opening a cancelled order with no refund and no reason is the state the
// chargeback arm went out of its way to avoid.
const nothingOwedRecord = () => ({
  refundStatus: null,
  // The state goes to null, so the refusal it might have carried goes with it: a stamp left on a
  // row with no refund state is a fact about an obligation the row no longer has, and the readers
  // pair it with `manual` only because nothing else clears it. The kind is the same fact and is
  // cleared with it: `providerRefusalOf` answers from the kind before it looks at the stamp, so a
  // kind left here would keep naming a refusal on a row that now owes nothing.
  refundProviderRefusedAt: null,
  refundRefusalKind: null,
  refundOwedMinor: null,
  refundOwedSource: null,
  refundSettledBaseMinor: null,
  refundNote:
    "Nothing is owed on this cancellation: the order had already had the whole payment returned, so there is nothing left to send.",
});

const notifyCancellation = async (
  // Required, not optional: a row written before the column existed has `null` here rather than
  // nothing, and `orderReferenceOf` is what turns that null into the six-character fragment. Made
  // required so the compiler holds the next caller - with `orderNumber?`, a caller passing a row
  // from a select that omits the field compiles and the sentence silently prints the fragment.
  order: { id: string; shopId: string; userId: string; total: number; paymentMethod?: string | null; orderNumber: string | null },
  creatorId: string,
  refund: BuyerRefundState,
  // Who cancelled. A seller who is told "the buyer cancelled" when an operator
  // did it acts on something false: they read it as the buyer changing their
  // mind, not as the platform closing the order.
  by: "buyer" | "operator" = "buyer",
  // The write that records the refund on the order failed, so the order says
  // nothing about it. The outcome is what the provider did, and the notices still
  // go out; what the seller must not read is "the payment was refunded" about a
  // record that does not carry it. The dispute path already refuses to say that
  // for the same condition, in the same words.
  refundRecorded = true,
  // The provider could not be READ at the door. The refund is pending because nobody asked
  // successfully, not because the provider accepted something, and the buyer's sentence must not
  // borrow the arm that was read. Defaults false so every existing caller keeps its words.
  refundUnreadable = false,
) => {
  const byOperator = by === "operator";
  const sellerTitle = byOperator ? "Order cancelled by our team" : "Order cancelled by the buyer";
  const sellerByLine = byOperator
    ? "was cancelled by our team, not by the buyer."
    : "was cancelled by the buyer.";
  // Only where a refund was actually owed. On an order where nothing was paid the
  // failed write has no refund to record, and sending the seller to record one
  // would hand them a task that does not exist - the same condition the admin
  // alert uses.
  const sellerRefundLine = !refundRecorded && refund !== "none"
    ? "The refund has not been recorded on the order yet, so a person has to check it and record it."
    : refund === "refunded"
      ? "The payment was refunded."
      : refund === "pending"
        ? "Its refund has not been confirmed yet."
        : refund === "manual"
          ? MANUAL_REFUND_PROMISE_SELLER
          : "Nothing was paid online.";
  // The buyer's words come from the same source the reconcile job and the case
  // decision use, so a refund reads the same way whichever path wrote it. This
  // path and the job both keep watching a pending refund, so it passes the
  // default follow-up: the confirmation notice the message promises is one the
  // sweep sends.
  // The buyer reads one sentence and has no way to check it, so the flag goes to
  // their copy too: a refund the order does not record is money nothing is
  // tracking, and telling them it is done is the one thing this must not say.
  const buyerCopy = buyerRefundCopy[refund]({
    orderId: order.id,
    // The row carries the number: `notifyCancellation`'s parameter requires it.
    orderNumber: order.orderNumber,
    by,
    method: refundMethodFor(order),
    unrecorded: !refundRecorded,
    unreadable: refundUnreadable,
    // This module's settle state is the provider's own answer, not a projection: "refunded" is
    // only ever the arm a caller reaches after the refund was paid out.
    moneyBack: refund === "refunded",
  });

  try {
    const shop = await prisma.shops.findUnique({
      where: { id: order.shopId },
      select: { sellerId: true, name: true },
    });
    if (shop?.sellerId) {
      await prisma.notifications.create({
        data: {
          title: sellerTitle,
          message: `Order ${orderReferenceOf(order)} (${order.total} EGP) ${sellerByLine} ${sellerRefundLine} The stock is back on the shelf.`,
          creatorId,
          receiverId: shop.sellerId,
          redirect_link: `/dashboard/orders`,
        },
      });
    }
  } catch (notifyError) {
    logger.error(
      `Order ${order.id} was cancelled but the seller was not notified: ${(notifyError as Error)?.message}`,
    );
  }

  try {
    await prisma.notifications.create({
      data: {
        title: buyerCopy.title,
        message: buyerCopy.message,
        creatorId,
        receiverId: order.userId,
        redirect_link: `/order/${order.id}`,
      },
    });
  } catch (notifyError) {
    logger.error(
      `Order ${order.id} was cancelled but the buyer was not notified: ${(notifyError as Error)?.message}`,
    );
  }
};

// A refund that has to be settled by hand is otherwise invisible: the
// reconciliation job only scans "pending", so an order that lands in "manual"
// sits there with nobody told. Whichever provider took the money, the admin
// hears about it.
// What an order is worth, in words, for a notice about it. A total that did not read is not
// printed as "NaN EGP": the person these notices are addressed to has to know there is no figure
// on the record rather than read a number that is not one.
const totalWords = (order: { total?: number | null }): string =>
  Number.isFinite(Number(order.total)) ? `${order.total} EGP` : "total could not be read";

const alertAdminsRefundNeedsManual = async (
  order: { id: string; total: number; paymentMethod?: string | null; orderNumber: string | null },
  reason?: string,
) => {
  try {
    const adminUser = await adminRecipient(logger);
    if (!adminUser) return;
    await prisma.notifications.create({
      data: {
        title: "Cancelled order refund needs manual settling",
        message: `Order ${orderReferenceOf(order)} (${totalWords(order)}, ${paymentMethodWordOf(order.paymentMethod) ?? "payment method not recorded"}) was cancelled and its refund has to be settled by hand. ${reason ? `${reason} ` : ""}The buyer has been told the refund is still owed and that our team will review it.`,
        creatorId: adminUser.id,
        receiverId: adminUser.id,
        redirect_link: `/dashboard/orders`,
      },
    });
  } catch (notifyError) {
    logger.error(
      `Order ${order.id} needs a manual refund but the admin was not notified: ${(notifyError as Error)?.message}`,
    );
  }
};

// A refund the provider answered but the order does not record. Every reader of
// the order - its page, the refund queue, a case deciding a refund of its own -
// acts on the row, and the row says nothing happened. This is the one refund
// alert that is not about paying the buyer: the money moved and a person has to
// write it down before a case reads the order as still owed. The reconcile job
// only scans "pending", so a record that never landed is not picked up by it.
const alertAdminsRefundNotRecorded = async (
  order: { id: string; total: number; paymentMethod?: string | null; orderNumber: string | null },
  state: "refunded" | "pending" | "manual",
) => {
  const words =
    state === "refunded"
      ? "a refund the provider has issued"
      : state === "pending"
        ? "a refund the provider accepted and is still settling"
        : "a refund nothing at the provider has issued";
  try {
    const adminUser = await adminRecipient(logger);
    if (!adminUser) {
      logger.error(
        `Order ${order.id}: it has ${words} but the order could not be updated to say so, and no admin account exists to tell. A case on it can decide a second refund.`,
      );
      return;
    }
    await prisma.notifications.create({
      data: {
        title: "Order refund could not be recorded",
        message: `Order ${orderReferenceOf(order)} (${totalWords(order)}, ${paymentMethodWordOf(order.paymentMethod) ?? "payment method not recorded"}) has ${words}, but the order could not be updated to say so. Until it is, the order reads as though nothing was refunded and a case on it can decide a refund of its own. Record it from Orders.`,
        creatorId: adminUser.id,
        receiverId: adminUser.id,
        redirect_link: `/dashboard/orders`,
      },
    });
  } catch (notifyError) {
    logger.error(
      `Order ${order.id} has ${words} and the order could not be updated, and the admin was not notified: ${(notifyError as Error)?.message}`,
    );
  }
};

// A refund the provider answered and the order refused to record, on the order's own log.
//
// The three refusals on the dispute resolution's refund write - the row moved under it, the row
// already records a settled refund, or the write threw - used to leave the order's log with
// nothing: a logger line and an admin alert, neither of which a reconciliation can read. The
// provider's answer stands whatever the write did, so the money is somewhere and the order does
// not say so; this appends the fact with the figure that was refused and the reason, and moves no
// column, because no column moved.
//
// It never throws into the caller. The write it is recording has already failed, and a trace that
// took the response down with it would lose the answer as well as the record.
const recordRefusedRefundRecord = async (input: {
  orderId: string;
  amountMinor: number | null;
  outcome: "refunded" | "pending" | "manual" | null;
  reason: "settled_elsewhere" | "row_moved" | "write_failed";
  /**
   * The state the write's own re-read found, for the one reason that covers three of them:
   * `settled_elsewhere` is answered for `refunded`, `disputed` and `manual_pending`, and the admin's
   * sentence has to name which. Absent on the other two reasons, where there is nothing to name.
   */
  refusedStatus?: string | null;
}): Promise<void> => {
  try {
    await prisma.$transaction((tx: Prisma.TransactionClient) =>
      recordOrderEventOnly(tx, {
        orderId: input.orderId,
        kind: "refund_record_refused",
        actorType: "system",
        // The cause, not a shape: this dispute resolution refusing this answer. A retry that
        // refuses again for the same reason is the same fact and appends once; a different
        // reason is a different fact and gets its own row.
        discriminator: `dispute-refund-record:${input.outcome}:${input.reason}`,
        data: {
          amountMinor: input.amountMinor,
          refundOutcome: input.outcome,
          reason: input.reason,
          refusedStatus: input.refusedStatus ?? null,
        },
      }),
    );
  } catch (traceError: any) {
    logger.error(
      `Order ${input.orderId}: the refund record was refused (${input.reason}) and the order's log could not be told either: ${traceError?.message}`,
    );
  }
};

// The refused refund records on an order's log, as the order screen reads them.
//
// A refund the provider answered and the order refused to write leaves no column behind - that is
// the whole reason the event exists - so the only place to read it is the log. Facts only: the page
// owns the words, the same way it owns the words for the case lines beside them.
const refundRecordRefusalsOf = (rows: any[]) =>
  rows
    .filter((row) => row?.kind === "refund_record_refused")
    .map((row) => ({
      at: row.at instanceof Date ? row.at.toISOString() : (row.at ?? null),
      amountMinor: typeof row.data?.amountMinor === "number" ? row.data.amountMinor : null,
      refundOutcome: typeof row.data?.refundOutcome === "string" ? row.data.refundOutcome : null,
      reason: typeof row.data?.reason === "string" ? row.data.reason : "unknown",
      // Read with the same type guard as the rest: an event written before this field existed
      // answers undefined and the line falls back rather than claiming a state it was never told.
      refusedStatus: typeof row.data?.refusedStatus === "string" ? row.data.refusedStatus : null,
      // The entries an unidentified movement could not choose between. Guarded the same way and
      // filtered to the ones that carry the figure the sentence names: a candidate without a
      // `landedMinor` is not something a person could pick between, so it is dropped rather than
      // printed as a blank.
      candidates: Array.isArray(row.data?.candidates)
        ? row.data.candidates
            .filter((candidate: any) => typeof candidate?.landedMinor === "number")
            .map((candidate: any) => ({
              amountMinor: typeof candidate.amountMinor === "number" ? candidate.amountMinor : null,
              landedMinor: candidate.landedMinor,
              paymentIntentId: typeof candidate.paymentIntentId === "string" ? candidate.paymentIntentId : null,
            }))
        : [],
    }));

// cancel order
export const cancelOrder = async (
  req: any,
  res: Response,
  next: NextFunction,
  // The same cancellation, run for an operator instead of the buyer. One path,
  // not a second copy: what differs is who is allowed to ask, why they say they
  // are asking, and the audit row that records it.
  opts: { asAdmin?: boolean } = {}
) => {
  try {
    const orderId = pathParam(req, "orderId");

    if (!orderId) {
      return next(new ValidationError("Order ID is required."));
    }

    // An operator has to say why. The reason is free text and goes on the order,
    // not in the audit row, which drops free text by design.
    const operatorReason = opts.asAdmin ? String(req.body?.reason ?? "").trim() : "";
    if (opts.asAdmin && operatorReason.length < 5) {
      return sendApiError(
        res,
        400,
        "A reason is required: say why this order is being cancelled, and it will be kept on the order.",
      );
    }

    const isValidObjectId = /^[0-9a-fA-F]{24}$/.test(orderId);
    if (!isValidObjectId) {
      return next(new NotFoundError("Invalid order ID format."));
    }

    const order = await prisma.orders.findUnique({
      where: { id: orderId },
    });

    if (!order || order.isDeleted) {
      return next(new NotFoundError("Order not found."));
    }

    // Who is asking, in the words the seller's notification needs. The buyer's
    // cancellation and an operator's are one path, and the seller must not be
    // told the buyer did it when the team did - on the happy path or on the one
    // where the refund answer is lost.
    const by: "operator" | "buyer" = opts.asAdmin ? "operator" : "buyer";

    // Only the order owner can cancel, unless an operator is doing it for them.
    if (!opts.asAdmin && order.userId !== req.user.id) {
      return res.status(403).json({ success: false, message: MONEY_REFUSALS.orderOtherAccountCancel });
    }

    // A second click on Cancel is not a failure: the first one worked. Saying
    // "only paid or pending orders can be cancelled" to a buyer who has just
    // cancelled reads as if their cancellation was rejected.
    if (order.status === "Cancelled") {
      return sendApiError(res, 409, "This order is already cancelled.");
    }

    // Paid orders can be cancelled, and so can cash on delivery orders that are still pending.
    const isCashOnDelivery = isCashOnDeliveryOrder(order.paymentMethod);
    // Exactly the statuses the buyer route allows. An operator cancelling an
    // abandoned unpaid order is not built: it would need its own statuses
    // (abandoned, pending_payment), and it is in the deferred file.
    const canCancelStatus =
      order.status === "Paid" || (order.status === "Pending" && isCashOnDelivery);
    if (!canCancelStatus) {
      return next(
        new ValidationError("Only paid or pending cash on delivery orders can be cancelled."),
      );
    }

    // An order that is already being refunded, or whose money a bank is pulling
    // back, must not be cancelled again. The claim below sets refundStatus to
    // "pending"; on a chargeback that would overwrite "disputed", the refund
    // would be issued, and the bank would take the money back too - the platform
    // pays twice for one order.
    if (refundStateRefusesCancel(order.refundStatus)) {
      return sendApiError(
        res,
        409,
        "This order is already being refunded or is under a payment dispute. It cannot be cancelled here.",
      );
    }

    // The same question asked of the two places a refund lives when no status records it: the
    // settled figure, and the fold of the order's own log. A partial refund sets neither a
    // status nor, when it is old, a figure - and the claim below would then price a hand payout
    // and ask the provider for the order's whole total on money part of which has already gone
    // back (order-cancel-refund-on-record.ts says why neither can be trusted). The buyer's page
    // asks the same predicate of the same two facts, so the button and the door agree.
    // One read answers both halves of the question: whether this door may take the order, and how
    // much a refund request may ask the provider to move. The second figure is the total less the
    // money that actually went back - not the total, which asks for money the buyer already has,
    // and not the claim's cap, which subtracts what was committed rather than what was settled.
    const refundOnRecord = await refundOnRecordRefusal(prisma, order);
    if (refundOnRecord.message) return sendApiError(res, 409, refundOnRecord.message);

    // A total that does not read as money cannot be refunded, and "nothing is outstanding" cannot
    // tell a genuinely free order from one whose total prices nothing: orderTotalMinor reads an
    // absent total as 0, and a total that overflows in piastres becomes Infinity, so neither is a
    // positive figure and both fail the same test. Where
    // a provider payment exists the difference is money the shop is holding, and cancelling with no
    // refund would keep it silently - worse than a cancellation that fails, which at least leaves
    // the order as it was. So the door refuses before the claim and the restock, rather than
    // closing the order with no refund. A row with no provider payment has nothing to send back and
    // takes the arm below.
    //
    // The intent is what tells the two apart, and it is not an arbitrary discriminator: an intent
    // means a payment may have moved, so a total that prices no refund is a question only a person can
    // answer; no intent means nothing was charged through a provider, so there is nothing to send
    // back automatically. The same figure therefore has two outcomes on purpose - refused with an
    // intent, cancelled with a person owing the refund without one - and the fact that separates
    // them is whether a provider could be holding the money.
    //
    // One question: does this total price a refund? Zero, a negative and an unparseable figure all
    // answer no, and the arm below treats them the same way - none of them is a figure a person can
    // send, and a row reading no money is not evidence that none was taken.
    const totalMinor = orderTotalMinor(order.total);
    // A total that prices a refund is a whole number of piastres above zero. Zero and a negative
    // price nothing, and a total that overflows in piastres (1e308, whose hundredfold is Infinity)
    // prices an amount no provider can take: the three are one answer, and it is the answer the
    // send gives, because both read the one predicate rather than a copy each.
    //
    // The overflow belongs here rather than at the send, and this door used to leave it to the
    // send: it tested `> 0`, the overflow passed, and processRefund refused the figure with
    // `refusedAmount: "unreadable"` - a result this door could not tell from a provider that
    // answered, so the cancellation was recorded as a refund that needs a person on a total nobody
    // can price. Asking before the claim means the figure the send is handed is one it can move.
    //
    // The figure it hands over is not this total but `refundOnRecord.outstandingMinor`: the total
    // less what settled, rounded by `outstandingRefundMinor` as this total is rounded by
    // `orderTotalMinor`. So this test holds for that figure only while both keep rounding - if the
    // outstanding arithmetic ever hands over a fractional figure, the send refuses it and this test
    // cannot see that.
    //
    // A total the ORM cannot read at all never reaches this service - Prisma refuses to load the
    // row - so no arm here is defending against an unparseable column.
    //
    // A fully discounted order cannot reach this arm either: checkout refuses a total below its
    // 50 EGP minimum before it mints an intent (payment.ts), so a zero total carrying an intent is
    // a total that was changed after the payment, not one the buyer's coupon produced. The total is
    // wrong on that row, which is why the sentence says a person has to correct it - and says it
    // that way rather than telling the reader to set it, because the reader is the buyer here and
    // the total is the seller's field.
    const totalReadsAsMoney = isSendableRefundMinor(totalMinor);
    if (!totalReadsAsMoney && order.paymentIntentId) {
      return sendApiError(
        res,
        409,
        "The total on this order does not price a refund, so there is no amount to send: nothing was refunded and the order was left as it was. A total that is missing, zero or less prices nothing, and a total that overflows when it is converted to piastres prices an amount no provider can take. A person has to correct the total before a refund can be sent.",
      );
    }

    // The column is not the authority on whether the order is over, and on this door it is not
    // the only place the ending is written. A row can read `Paid` over a log whose third event
    // is `cancelled`; a cancel that trusts the column there appends a second cancellation,
    // restocks units that are already back, and on a cash order queues a refund obligation for
    // cash nobody collected. So the log answers too, folded exactly as every screen folds it.
    // It is asked here rather than first because it is the only guard on this door that needs a
    // read: the two above refuse from the row alone, and an order they refuse does not pay for a
    // query.
    const cancelLogEvents = (
      await readOrderLog(prisma, orderId)
    ).map(storedHeadlineEvent);
    if (cancelledInLogRefusesCancel(orderStateForScreen(order.stateProjection, order.stateVersion, cancelLogEvents, order.refundedMinor ?? null))) {
      return sendApiError(res, 409, "This order is already cancelled.");
    }

    // An open case holds this order's money, and its decision is the only path
    // that may refund it. Cancelling here would refund under this route's key
    // while the case refunds under its own, and neither dedupes the other.
    const held = caseHoldsTheMoney(order);
    if (held) return sendApiError(res, 409, held);

    // A decided case that still stands against the money moving blocks the cancel, and it is
    // the decision that blocks it rather than the open-case mark above: the decision is what
    // clears that mark, so on a decided order the guard above is always silent. Cancelling
    // here would refund under this route's key what an operator decided to keep, pay the
    // buyer back and still owe the replacement, or pay a second time for money the bank
    // already returned. Read here to answer the buyer; the claim asks again in its own
    // transaction, which is where it is enforced.
    const standing = await standingDecisionRefusal(prisma, order.id);
    if (standing) return sendApiError(res, 409, standing.message);

    // Can only cancel if not yet packed. The line lives in packages/utils/delivery-status.ts, because
    // the expiry decision cancels orders too (row 1139) and a second copy of this rule is how one
    // route ends up cancelling what the other refuses.
    // An operator may stop an order that is packed and has not shipped: the units are still in
    // the seller's hands, and a fraud, a duplicate, a wrong item or a buyer on the phone has no
    // other door that stops the parcel. Shipped and beyond stay refused on both doors - the
    // parcel is with a carrier, and the door for that is a return, which is not built. The rule
    // itself lives beside the buyer's in packages/utils/delivery-status.ts.
    const cancellableHere = opts.asAdmin
      ? isCancellableDeliveryStatusByOperator(order.deliveryStatus)
      : isCancellableDeliveryStatus(order.deliveryStatus);
    if (!cancellableHere) {
      // Name the state it is actually in: "after it has been packed" is wrong
      // for an order that has already shipped or been delivered.
      return next(
        new ValidationError(
          order.deliveryStatus === "Packed"
            ? "Order cannot be cancelled after it has been packed."
            : `Order cannot be cancelled: it is already ${String(order.deliveryStatus).toLowerCase()}. A refund from here is a return, and returns are not built yet.`,
        ),
      );
    }

    // Claim the cancellation first, in one transaction with the stock giving back,
    // so only one request can ever reach the refund. The order is marked
    // refundStatus "pending" until the refund is settled.
    const items = await prisma.order_items.findMany({ where: { orderId: order.id } });
    const claimAndRestock = () =>
      prisma.$transaction(async (tx) => {
        // The claim matches everything the decision above depended on: the same
        // status, the same delivery step and no refund. A seller marking Packed
        // or Shipped between the read and this write would otherwise let both
        // through - the buyer refunded and the goods on their way.
        // Nothing returned the units outside this call: completion committed them, so this body
        // restocks and releases the redemption.
        return cancelOrderClaim(tx, order, items, {
          asAdmin: opts.asAdmin,
          operatorReason,
          operatorId: req.user?.id ?? null,
          unitsAlreadyReturned: false,
        });
      });
    // Two cancels at the same time can collide in Mongo with a write conflict.
    // That race is transient, so try once more, then answer 409 like any lost race.
    type Claim = {
      salesRestored: Set<string>;
      // One entry per redemption row the cancel deleted, carrying the row's own
      // id and key: the undo puts back the rows that were released, not one row
      // per coupon, and it needs both to do that.
      releasedRedemptions: {
        id: string;
        couponId: string;
        createdAt: Date;
        dedupeKey: string | null;
      }[];
    };
    let claimed: Claim | false;
    try {
      claimed = await claimAndRestock();
    } catch (e) {
      if (!isWriteConflict(e)) throw e;
      try {
        claimed = await claimAndRestock();
      } catch (e2) {
        if (!isWriteConflict(e2)) throw e2;
        claimed = false;
      }
    }
    if (!claimed) {
      return sendApiError(res, 409, "This order was already cancelled or changed.");
    }
    // For the code below: the products whose totalSales this cancellation took
    // down, so the undo only gives it back to those, and the coupon uses it
    // gave back, so an undo can take them up again.
    const { salesRestored, releasedRedemptions } = claimed;

    // Refund through the payment abstraction (the provider call is idempotent per order).
    // If it fails, the cancellation is undone so the order stays as it was.
    // loaded here so the Stripe client is only created when a refund is needed
    const { processRefund } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
    // Only money that was taken can be sent back. An unpaid order - cash on
    // delivery that never arrived, or an operator closing an abandoned card
    // order - is cancelled and restocked with nothing to refund, and the
    // provider is never asked for a refund that was never paid.
    const nothingWasPaid = order.status !== "Paid";
    // Whether the bank already took this payment back. A lost chargeback means the buyer
    // has the money, so this cancellation owes nothing and must not queue a refund: the
    // unattended sweep would try to send it, and a person would be asked to send it too.
    // The claim asks the same question of the write, so a loss landing in between makes
    // this claim match nothing instead of queueing a refund.
    const lossRecorded = chargebackLossRecorded(order);
    let refundResult;
    // The provider's last reading about this order's refund, carried from the arm that took it to the
    // record write below. The arm that lost the send's answer probes for it (`refundStateAtProvider`);
    // a send that answered says `succeeded` or `inflight` by itself. Left null on the arms that hold a
    // `manualReason` rather than a state, and null reads as "nobody asked".
    let refundProviderStateRead: "succeeded" | "inflight" | "none" | "unknown" | null = null;
    // Whether the provider answered that it will not send this refund. Two writers feed it, and
    // they are different facts: the send's refusal arrives as a throw carrying `providerRefusal`
    // (read in the catch below), while `manualReason: "provider-unreadable-permanent"` on a
    // returned result is the pre-flight `refunds.list` read answering permanently - a refused
    // check, not a refused send, where nothing was attempted at all.
    let refundRefusedByProvider = false;
    try {
      refundResult = nothingWasPaid
        ? { refunded: false, pending: false, message: "Nothing was paid on this order." }
        : lossRecorded
          ? { refunded: false, pending: false, message: CHARGEBACK_LOSS_NO_REFUND_NOTE }
          : !totalReadsAsMoney
            ? {
                refunded: false,
                pending: false,
                manual: true,
                manualReason: "no-provider" as const,
                // Every row that reaches this arm is Paid, so money was taken. A missing intent does
                // not prove otherwise: a card can be charged without one on the record - that is the
                // row the no-paymentIntentId arm of the send exists for, and the one this route's own
                // outcome copy names - so "no intent" is not evidence that nothing was charged. Nor
                // does a total of zero or less price what is owed: an order that cost nothing and an
                // order whose total was lost or corrupted to a negative both read as no money, and
                // only the first is true. So the arm says what it knows - the buyer paid, nothing can
                // be sent back automatically, and a person prices it from the payment record.
                message:
                  "The buyer paid, and no provider payment is on record, so nothing can be sent back automatically. The total on this order does not price a refund either, so a person has to settle it by hand and price it from the payment record.",
              }
            : await processRefund(
              {
                id: order.id,
                paymentMethod: order.paymentMethod,
                paymentIntentId: order.paymentIntentId,
                total: order.total,
              },
              {
                // The amount this send moves: what is still owed. Without it the request is the
                // order's whole total, which on a partly settled row asks the provider for money
                // the buyer already has back. It is the second argument, not a field of the first:
                // the send reads its options from there, so an `amountMinor` on the order object is
                // read as nothing at all - which is what this call did while the require above was
                // untyped and the compiler could not see the shape.
                amountMinor: refundOnRecord.outstandingMinor,
                // The promise this send belongs to, from the same pair the order log's
                // `refund_committed` discriminator uses. A key naming only the order made a second
                // promise on the same order the same request as the first, so the provider answered
                // with the first refund and the new amount never left.
                idempotencyKey: refundPromiseKey(
                  order.id,
                  order.paymentIntentId,
                  refundOnRecord.outstandingMinor,
                  (order as any).refundSettledMinor ?? 0,
                ),
              },
            );
    } catch (refundError) {
      logger.error(`Refund failed for order ${order.id}: ${(refundError as Error)?.message}`);
      // The attempt was made and the provider answered that it will not send it. This is the
      // throw the sentence "an automatic attempt was made and did not go through" is true for.
      const refusal = (refundError as any)?.providerRefusal;
      refundRefusedByProvider = refusal === "failed" || refusal === "cancelled";
      // The refund call may have reached the provider even though its answer
      // never came back (a timeout, a dropped connection). Undoing the
      // cancellation then would leave the buyer with both the refund and a
      // live Paid order, so check before reverting anything.
      // The check answers one of six things, and "the provider could not be
      // asked" is not one of the facts about the money. It starts as unreadable
      // because that is what a check that throws means.
      let refundAnswer: RefundIssuedAnswer = "provider-unreadable";
      if (!refundRefusedByProvider) {
        try {
          const { refundAlreadyIssued } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
          refundAnswer = await refundAlreadyIssued({
            id: order.id,
            paymentMethod: order.paymentMethod,
            paymentIntentId: order.paymentIntentId,
            // Without the order's share, the check cannot tell this order's
            // refund from another order's on the same intent.
            total: order.total,
            // The amount the failed send would have moved: a check against the order's whole
            // share would miss the refund this request was for and match one it was not.
            amountMinor: refundOnRecord.outstandingMinor,
          });
        } catch { /* provider-unreadable: nothing is issued on a guess */ }
      }
      if (refundRefusedByProvider) {
        // The provider answered the send itself and said it will not send this refund, so this is
        // not a lost answer and there is nothing to check: a retry cannot change a received
        // refusal, and asking the provider again would only confirm it. The row is a hand refund a
        // person sends another way, and it is recorded as one - not left Cancelled with a pending
        // refund the sweep would keep sending and the provider would keep refusing, and not
        // `not-issued`, which would undo the cancellation the buyer already has.
        refundResult = {
          refunded: false,
          pending: false,
          manual: true,
          manualReason: "provider-refused-send",
          message: PROVIDER_REFUSED_SEND_NOTE,
        };
      } else if (refundAnswer === "issued") {
        // A refund that is live at the provider is not a refund it has paid out:
        // a pending or requires_action one can still fail. Only money the
        // provider has actually sent is recorded as refunded. Anything else keeps
        // the order Cancelled with a pending refund, which the sweep keeps
        // checking and hands to a person after a day.
        let paidOut: "succeeded" | "inflight" | "none" | "unknown" = "unknown";
        try {
          const { refundStateAtProvider } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
          paidOut = await refundStateAtProvider({
            id: order.id,
            paymentMethod: order.paymentMethod,
            paymentIntentId: order.paymentIntentId,
            total: order.total,
          });
        } catch { /* unknown: not paid out as far as anyone can say */ }
        // This door's own reading, kept for the write: `refundResult` below carries a reason or a
        // sentence, and neither of those is what the provider said about the money.
        refundProviderStateRead = paidOut;
        if (paidOut === "succeeded") {
          refundResult = { refunded: true, pending: false, message: "Refund confirmed at the provider after a lost response." };
        } else {
          // Only inflight means the provider holds this refund and has not paid it
          // out. none has no refund at all and unknown could not be read, so
          // neither may be described as one the provider is still sending.
          const why =
            paidOut === "inflight"
              ? "The provider has this refund and has not paid it out yet"
              : paidOut === "none"
                ? "The provider reported no refund for this order"
                : "The provider's state could not be read";
          refundResult = {
            refunded: false,
            pending: true,
            message: `${why}; it stays pending and the reconciliation job keeps checking it.`,
          };
        }
      } else if (refundAnswer === "provider-unreadable") {
        // The provider could not be asked, so nobody knows whether the money
        // moved. The cancellation stands - the stock is back and the order is
        // closed - and the refund stays pending so the sweep asks again. Said
        // differently from the branch below on purpose: this one is a failed
        // read, and telling the buyer a person has taken it over would be false
        // while the next sweep will simply look again.
        //
        // The row is marked `unverified` rather than left `pending`, because this door already
        // knows the one fact `pending` does not carry: nobody has an answer about this refund. The
        // status and the `refund_unverified` event commit together, so the doubt has a start time
        // instead of waiting for a later pass to give it one, and the sweep still selects the row -
        // `unverified` is one of the states it asks about - so nothing stops being watched. The
        // answer to the buyer is unchanged: the reconciliation job is still checking it.
        const unverified = refundUnverifiedTransition(
          order.id,
          "case-refund-unverified",
          refundOnRecord.outstandingMinor,
          new Date(),
        );
        const markedUnverified = await recordOrderEventIn(prisma, unverified.event, {
          where: { id: order.id, AND: [refundableFrom("pending")] },
          data: unverified.data,
        });
        if (markedUnverified.count !== 1) {
          logger.error(
            `Could not record that order ${order.id}'s refund answer was lost: the row moved under the write. The provider may have taken the refund and the order does not say so.`,
          );
        }
        logger.warning(`Could not read the refund state of order ${order.id} at the provider; it stays Cancelled with the refund unverified and the reconciliation job will ask again.`);
        await notifyCancellation(order, req.user.id, "pending", by, true, true);
        return res.status(200).json({
          success: true,
          message:
            cancelledMessage("pending", order, by, refundMethodFor(order), false, true),
          refund: { refunded: false, pending: true },
        });
      } else if (refundAnswer === "provider-unreadable-permanent") {
        // The provider's own record could not be read, and asking again will not change
        // that: no refund was sent, so nothing is issued here and a person reads the
        // provider before settling it.
        //
        // This arm used to write `pending` and tell the buyer the pending sentence, while its own
        // comment said asking again would be refused again. That is the same defect as the arm
        // below, one branch up: a `pending` row is picked up by the reconcile sweep, asked four
        // times over a day, and only then handed to a person - a day of retries against a failure
        // that cannot clear. It is written as `manual` here for the same reason the arm below
        // is, so the two branches onto this rail do not tell a buyer two different things about
        // the same kind of dead end.
        logger.error(
          `Could not read the refund state of order ${order.id} at the provider, and asking again will not change that; it stays Cancelled with the refund queued for a person to send.`,
        );
        const refusedQueued = refundCapThisCancelQueues(order);
        const refusedNothingToSend = nothingLeftToSend(order, refusedQueued);
        await prisma.orders.updateMany({
          where: refundRecordWhere({
            orderId: order.id,
            statusAsRead: order.refundStatus ?? null,
            refundedMinor: order.refundedMinor ?? null,
            refundSettledMinor: (order as any).refundSettledMinor ?? null,
          }),
          data: refusedNothingToSend
            ? nothingOwedRecord()
            : {
                refundStatus: "manual",
                // No refusal stamp, because nothing was refused. This arm is the pre-flight
                // `refunds.list` read answering permanently: a refused CHECK, where no refund was
                // ever sent. `providerRefusedRefund` reads the stamp as "the provider answered and
                // said it would not send this refund", and it feeds the buyer's failed-refund line,
                // the admin's `manual_refused` word and the order log - so a stamp here tells three
                // readers that a send was refused that never happened. The row is manual, the note
                // says the check failed, and the sibling door onto the same provider answer
                // (`refundRefusedByProvider` above, which stays false for it) already says so.
                //
                // Written null rather than left alone: a `manual` write decides the stamp's fate,
                // and this obligation is not the one a provider refused. A stamp left behind on this
                // row pairs with the status and prints a refusal of a refund nobody refused - which
                // is the same defect in the other direction.
                refundProviderRefusedAt: null,
                // And the positive fact beside it: the refusal this row did get is a refused CHECK,
                // which is what the queue's note and the withheld confirm control read. The stamp
                // stays null because no send was refused; this column is how a reader can tell the
                // two apart without inferring anything from an absence.
                refundRefusalKind: "refused_check",
                // The provider WAS asked: this arm exists because `refunds.list` answered. So the
                // reading is `unknown` and it is dated, the same answer the sweep writes for the
                // same response (`providerStateOnHandOver`, settle-pending-refund.ts:685) and the
                // same one the record write below gives the returned spelling of this reason. Null
                // here said nobody asked, which is the opposite of what this arm knows.
                refundProviderState: "unknown",
                refundProviderReadAt: new Date(),
                ...(refusedQueued.owedMinor === null || !isSendableRefundMinor(refusedQueued.owedMinor)
                  ? { refundOwedMinor: null, refundOwedSource: null, refundSettledBaseMinor: null }
                  : {
                      refundOwedMinor: refusedQueued.owedMinor,
                      refundOwedSource: "cap",
                      refundSettledBaseMinor: refusedQueued.baseMinor,
                    }),
                refundNote:
                  "The payment provider refused the refund-state request permanently, so the refund needs a person: check the provider before sending anything.",
              },
        });
        await notifyCancellation(order, req.user.id, refusedNothingToSend ? "refunded" : "manual", by);
        return res.status(200).json({
          success: true,
          message: cancelledMessage(refusedNothingToSend ? "refunded" : "manual", order, by, refundMethodFor(order)),
          // `manual` travels with the answer, not only in the row: the status this arm just wrote
          // is "manual" - a person sends this refund - and a consumer that reads only `pending`
          // concludes a job is watching it, which no job is. Every arm that queues a hand refund
          // says so here, so the screens do not have to infer it from a status they cannot see.
          refund: {
            refunded: refusedNothingToSend,
            pending: !refusedNothingToSend,
            ...(refusedNothingToSend ? {} : { manual: true, manualReason: "provider-unreadable-permanent" }),
          },
        });
      } else if (
        refundAnswer === "partial" ||
        refundAnswer === "unattributable" ||
        refundAnswer === "no-provider"
      ) {
        // The provider answered, and the answer is not this order's to act on.
        //
        // The order is recorded as a hand refund, which is the word the refund queue reads
        // (`REFUND_QUEUE_STATUSES` is `["manual","manual_pending"]`).
        //
        // It used to stay `pending`. A `pending` row is not lost: the reconcile sweep selects it,
        // asks the provider four times, and once the row is a day old it writes `manual` with a cap
        // and tells an admin. So a person did see it - a day later. The defect is the day and the
        // sentence: the door already knew a person would have to settle this, and the buyer was
        // told the machine was still working. On this arm a second read can genuinely resolve an
        // answer that could not be attributed, which is why the sweep re-asks; on the arm above
        // the provider has refused permanently, so the day of retries buys nothing there. This is
        // rule 3060: the two doors onto this rail speak one vocabulary, and this one now writes
        // what the case door writes.
        //
        // The cap and the base are the cancel door's own function, and the where is its own
        // document, so the figure a person is asked to send is the one this door would have
        // computed for itself.
        //
        // A cap is only queued when it is sendable, the predicate the sweep's own hand-off asks
        // before it writes one (`capRecorded` in settle-pending-refund.ts). Nothing between the
        // read and this write checks the owed figure, so a Paid row already carrying a refund that
        // covers its total would otherwise queue `refundOwedMinor: 0` with source "cap" - a figure
        // the queue lists, because its read filters on status, case-refused ids and the chargeback
        // clause, and on nothing about the amount.
        //
        // Not the same shape as the reverted-cancellation arm below (`refundStatus: "manual"` with
        // a debt note): that arm writes `manual` because its row goes back to a pre-cancel status
        // and a parked `pending` row would be on no clock and in no queue. This row stays
        // Cancelled, so the sweep does still see it - this write is the queue half, not a second
        // copy of that one.
        logger.error(`Could not attribute the provider's refund state for order ${order.id} (${refundAnswer}); it stays Cancelled with the refund queued for a person to send.`);
        const queued = refundCapThisCancelQueues(order);
        // Two questions, and this arm may only answer the first. "How much is owed" is arithmetic
        // and the cap answers it. "May a person be told to send it" is a question about what we
        // know, and on this arm we know nothing: the provider's answer could not be attributed.
        //
        // The arm used to be chosen by `nothingLeftToSend`, which is true only when the cap is null
        // or unsendable - so a row whose commitment had no carrier, once the cap started covering it,
        // silently turned into an instruction to a person to pay money nobody had read the provider
        // for. That is the double-pay shape this arm exists to avoid, arrived at by arithmetic.
        //
        // So the status stays null here whatever the cap says: nothing in this row tells a person to
        // send anything. The owed figure is still carried when the cap prices one - the money is
        // owed, and dropping the figure is the other failure - and the note says which of the two
        // facts a reader is looking at.
        const carriesOwed = queued.owedMinor !== null && isSendableRefundMinor(queued.owedMinor);
        // The cap, and nothing else. Nothing moved here, so there is no movement to record: this arm
        // records an obligation, not a refund, and `orders.refundedMinor` stays where it was.
        //
        // The log gets no `refund_committed` for it, and that is the 22 Dec decision
        // (todo-01MA3WQ01HSKJARSNHSD59VYZA) rather than an omission: the log records what happened to
        // the money, the fold is a lifetime total, and the column is the only authoritative current
        // figure. A commitment appended here would move the fold while the column stood still -
        // `recordRefundMovementIn`'s own contract is "a caller hands over what it moved", and this arm
        // moves nothing - and an admin screen renders the fold's `committedMinor` beside the column's
        // `refundedMinor` on one page (`apps/admin-ui/src/app/order/[id]/page.tsx:204`, `:328`), so
        // the append would show committed money the column says is not there.
        //
        // What a reader needs instead is the obligation this row now carries, and that is the column:
        // `refundOwedReading` prices it, and the case decision's capacity check reads the same figure
        // (`case-decision.ts`, "what this row has promised and not sent") so a second decision on this
        // row cannot commit the same money again.
        //
        // One conditional write, on the row this arm read. Its count is read below: a miss means the
        // row moved under the write, and that is a fact about the record rather than about the
        // cancellation - so it is logged and not retried, because the stock is back and the buyer is
        // told the refund is with a person either way. A cap nobody wrote and a cap whose record did
        // not land look the same from the response, and only this line tells them apart.
        //
        // No transaction, deliberately: this arm writes one row and nothing else, so there is no
        // second write for a transaction to hold together. It had one while it also appended a
        // commitment, and that append came out on review.
        const capWrite = await prisma.orders.updateMany({
          where: refundRecordWhere({
            orderId: order.id,
            statusAsRead: order.refundStatus ?? null,
            refundedMinor: order.refundedMinor ?? null,
            refundSettledMinor: (order as any).refundSettledMinor ?? null,
          }),
          data: {
            refundStatus: null,
            ...(carriesOwed
              ? {
                  refundOwedMinor: queued.owedMinor,
                  refundOwedSource: "cap",
                  refundSettledBaseMinor: queued.baseMinor,
                }
              : { refundOwedMinor: null, refundOwedSource: null, refundSettledBaseMinor: null }),
            refundNote: carriesOwed
              ? "The payment provider's answer for this order could not be attributed to it, so nothing here is an instruction to send: a person has to read the provider first. The figure recorded is what is owed on the order if the provider shows nothing has gone back."
              : "The payment provider's answer for this order could not be attributed to it, and nothing is owed on this cancellation: the order had already had the whole payment returned.",
          },
        });
        if (capWrite.count !== 1) {
          logger.error(
            `Order ${order.id}: the cancellation stands, but the refund record for an unattributable provider answer did not land - the row moved under the write, so nothing here says what is owed.`,
          );
        }
        // The cancellation itself stands: the stock is back and the buyer's
        // order is closed. Both sides are told, and the response says what is
        // true - the order is cancelled, the refund is with a person - so the
        // buyer is not told the cancel failed when it did not.
        // The buyer's sentence follows the money, not the instruction. "refunded" is only true when
        // nothing is owed. When the cap prices something, the money is owed and the provider was
        // not read - which is the state this vocabulary already has a word for: the pending arm
        // with `unreadable`, the same pair the refused arm passes below. It says the provider could
        // not be reached and does not promise who pays or when, because nobody has been told to.
        await notifyCancellation(
          order,
          req.user.id,
          carriesOwed ? "pending" : "refunded",
          by,
          false,
          carriesOwed,
        );
        return res.status(200).json({
          success: true,
          message: cancelledMessage(carriesOwed ? "pending" : "refunded", order, by, refundMethodFor(order), false, carriesOwed),
          // The answer follows the money the same way the sentence does. `pending` is true
          // whenever anything is owed, because the reconciliation job re-asks on this arm and a
          // second read can resolve an answer that could not be attributed. `manual` is not said
          // here: this row instructs nobody, and the answer must not promise a person who has not
          // been asked.
          refund: {
            refunded: !carriesOwed,
            ...(carriesOwed ? { pending: true } : {}),
          },
        });
      } else if (refundAnswer === "not-issued") {
        // definitely no refund at the provider: undo the cancellation so the
        // order stays exactly as it was
        // What the undo did, so the answer can say something true: it put the
        // order back, it found the order already moved on, or it could not
        // finish and rolled back.
        // Held in an object because the transaction callback sets it: a plain
        // let is narrowed to its initial value by the compiler across closures.
        const undoState: { outcome: "reverted" | "changed-elsewhere" | "blocked" } = { outcome: "blocked" };
        const claim = { lost: false };
        try {
          await prisma.$transaction(async (tx) => {
            const reverted = await recordOrderEvent(
              tx,
              {
                orderId,
                kind: "cancellation_reverted",
                actorType: "admin",
                actorId: req.user?.id ?? null,
                discriminator: `undo:${order.status}`,
                position: "rowVersion",
                data: {
                  status: order.status,
                  deliveryStatus: order.deliveryStatus ?? null,
                  // Why this cancellation did not stand. The order goes back to exactly what it
                  // was, so there is no money field to carry the answer and no refund record to
                  // hang it on - and without it the row reads as a cancel that simply did not
                  // happen. The admin path records the same provider answer as a hand refund and
                  // this one recorded nothing, so the buyer's "contact support" pointed at
                  // silence: the fact that would let a person help existed only in a log line
                  // that had already rolled. Measured on the running stack: a permanent 400 from
                  // the provider produced events cancelled then cancellation_reverted with no
                  // mention of the provider anywhere in either.
                  refundRefusedByProvider: true,
                  refundRefusal:
                    "The payment provider refused the refund, so nothing was sent and the cancellation was undone.",
                },
              },
              {
              // The row must still be the one this request cancelled and queued a refund on, and
              // the two figures it queued must still be the ones this request computed: the
              // release below takes back a cap, and a cap somebody else wrote is not this undo's
              // to take. A pin that misses is not a failure - the row stays Cancelled with a
              // pending refund, which is the state the settle sweep selects and sends, so a
              // refused undo hands the row to the path that owns it. Not immediately: the sweep
              // skips a cancellation younger than REFUND_CHECK_DELAY_MS (order-lifecycle.job.ts:1094,
              // fifteen minutes), so the row is picked up on a later pass. Do not add a retry here.
              where: {
                id: orderId,
                status: "Cancelled",
                refundStatus: "pending",
                AND: cancelClaimReleaseArms(order),
              },
              data: {
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                refundStatus: null,
                // The cap, the base and the note this cancellation queued go back with the
                // status. Leaving them was a false money fact with a reader and no queue: the
                // order reads Paid, refundStatus is null, and refundStillOwedMinor answers the
                // whole order - which refundOwedReading prices, so the seller's own card says a
                // refund is waiting to be sent on an order nobody refunded.
                ...cancelClaimReleaseData(order),
                updatedAt: new Date(),
              },
            }).catch((logError: unknown) => {
              // The event is the first write in this transaction, so its failure is what rolls the
              // undo back - and the catch below reports the undo. That sentence is true and does not
              // say which write failed: an operator reads "the undo was blocked" and never learns that
              // the order's log is short of a fact the columns no longer carry. So the failure is
              // named where it happened, and rethrown so the transaction still rolls back.
              throw new Error(
                `the cancellation_reverted event could not be appended, so the undo was rolled back: ${
                  (logError as Error)?.message ?? String(logError)
                }`,
              );
            });
            if (reverted.count !== 1) {
              claim.lost = true;
              return;
            }
            for (const item of items) {
              // Give the stock back only as far as there is stock to take: a
              // sale between the cancel and this undo can leave less than this
              // order added, and a plain decrement would drive it negative.
              const undo = await tx.products.updateMany({
                where: { id: item.productId, stock: { gte: item.quantity } },
                data: salesRestored.has(item.productId)
                  ? { stock: { decrement: item.quantity }, totalSales: { increment: item.quantity } }
                  : { stock: { decrement: item.quantity } },
              });
              if (undo.count === 0) {
                // The stock this order put back is gone to a sale that happened
                // after the cancel, so this undo cannot be complete. Throwing
                // rolls the whole thing back instead of leaving a reverted
                // order whose stock never came back: the order stays Cancelled
                // with a pending refund, which is a state a person can find and
                // settle by hand.
                throw new Error(
                  `product ${item.productId} no longer has ${item.quantity} in stock to take back`,
                );
              }
            }
            // Put the coupon use back. The undo restored the order, the stock
            // and totalSales but not the code, so a buyer whose refund failed
            // kept a one-time code the cancel had already given back.
            for (const row of releasedRedemptions) {
              // A second undo must not write a second row for the same use: the
              // per-user limit counts rows, so two of them let the buyer spend one
              // code twice. coupon_redemptions has no unique key on
              // (orderId, userId), so nothing in the schema refuses it (row 698);
              // this read is the guard and that index is the fix. The row and the
              // counter are written in the same transaction, so a row that is
              // already there means an earlier undo also counted its use - which
              // is why this skips the counter and the allowance as well, not just
              // the insert.
              const dedupeKey = redemptionDedupeKey({
                couponId: row.couponId,
                userId: order.userId,
                orderId: order.id,
                sessionId: order.sessionId,
              });
              // Asked by the released row's own id first, because that is the row
              // this is putting back: the cancel gave back one use per row it
              // deleted, so a second released row for the same coupon is a second
              // use the buyer had, and asking only the derived key let the first
              // restored row answer for it. That is how a cancel that released two
              // came back as one.
              //
              // A second undo is still refused: the first one restored this id, so
              // this finds it. The key is read too, for the case it names a row
              // this id does not - a completion that wrote the use while the order
              // sat cancelled would be one.
              const alreadyThere = await tx.coupon_redemptions.findFirst({
                where: { OR: [{ id: row.id }, { dedupeKey }] },
                select: { id: true },
              });
              if (alreadyThere) {
                logger.warning(
                  `Undoing the cancellation of order ${order.id}: the redemption row ${row.id} for coupon ${order.couponCode ?? row.couponId} (${row.couponId}) was already there, so no second row was written and its use was not counted again. Path: redemption row already present.`,
                );
                continue;
              }
              const code = await tx.discount_codes.findUnique({
                where: { id: row.couponId },
                select: { usedCount: true, maxUses: true },
              });
              // Which of the three ways the counter could not be given back, if
              // any. The redemption row goes back either way: the counter is a
              // number a person can reconcile, but a missing row means the
              // restored order is discounted and the buyer's per-user allowance
              // still looks unused, so the same code can be spent twice.
              let counterPath: string | null = null;
              if (!code) {
                counterPath = "coupon row gone";
                logger.warning(
                  `Undoing the cancellation of order ${order.id}: coupon ${order.couponCode ?? row.couponId} (${row.couponId}) no longer exists, so its use was not counted again and there is no counter to reconcile. Path: ${counterPath}.`,
                );
              } else if (
                // The counter is what this decision is about: giving a use back
                // is only safe while the code is under its cap, and a claim in
                // flight is not a redemption the counter has counted yet.
                couponLimitRefusal({
                  usedCount: code.usedCount,
                  heldForCode: 0,
                  maxUses: code.maxUses,
                }) === "cap"
              ) {
                // Another order took the last use while this cancellation was
                // being undone. Taking one back would put the code over its own
                // limit, so it stays spent and a person decides.
                counterPath = "coupon at its limit";
                logger.error(
                  `Undoing the cancellation of order ${order.id}: coupon ${order.couponCode ?? row.couponId} (${row.couponId}) is at its limit (used ${code.usedCount} of ${code.maxUses}), so the buyer's code stays spent and this order's use is not counted: usedCount is one low for this code. Path: ${counterPath}.`,
                );
              } else {
                // Matching the usedCount that was read makes this a compare-and-set:
                // a use taken between the read and the write loses the match and
                // this undo leaves the code alone instead of overwriting the count.
                const claimedUse = await tx.discount_codes.updateMany({
                  where: { id: row.couponId, usedCount: code.usedCount },
                  data: { usedCount: { increment: 1 } },
                });
                if (claimedUse.count !== 1) {
                  // A use landed between the read and the write, so this undo
                  // did not take its use back.
                  counterPath = "another use landed first";
                  logger.warning(
                    `Undoing the cancellation of order ${order.id}: coupon ${order.couponCode ?? row.couponId} (${row.couponId}) took another use while the undo was running (usedCount read ${code.usedCount}, this order's use would have made it ${code.usedCount + 1}), so its use was not counted again: usedCount is one low for this code. Path: ${counterPath}.`,
                  );
                }
              }
              // Unconditional, and that is the point: this row is what the
              // per-user limit counts, so without it the buyer can use the same
              // code again on the order that was just restored.
              await tx.coupon_redemptions.create({
                data: {
                  // The id it had when the cancel released it. That is what makes
                  // this the same row rather than a new one, and what makes a
                  // second undo a no-op instead of a second use.
                  id: row.id,
                  couponId: row.couponId,
                  userId: order.userId,
                  orderId: order.id,
                  createdAt: row.createdAt,
                  // The key it carried, not one computed now. A row written before
                  // the column existed has none and cannot be given one
                  // (coupon-redemption.ts), and giving the second row of a legacy
                  // pair the first one's key is a duplicate the partial index
                  // refuses - inside a transaction, which aborts the whole undo
                  // rather than raising something this loop could carry on from.
                  ...(row.dedupeKey ? { dedupeKey: row.dedupeKey } : {}),
                },
              });
              // The restored row is a use the buyer holds again, so the
              // allowance takes it back with the row.
              await retakeCouponUse({
                prisma: tx,
                couponId: row.couponId,
                userId: order.userId,
              });
            }
          });
          // Set after the transaction returned, not inside it: a commit-time
          // write conflict rolls the whole thing back, and inside the callback
          // the outcome was already "reverted" by then, so the buyer was told the
          // order was put back when it was still Cancelled.
          undoState.outcome = claim.lost ? "changed-elsewhere" : "reverted";
        } catch (revertError) {
          undoState.outcome = "blocked";
          // The transaction rolled back: the order is still Cancelled with
          // refundStatus "pending", which the reconciliation job retries and only
          // hands to a person after 24 hours. Nobody is watching that clock, so
          // the admin hears now.
          logger.error(
            `Could not undo the cancellation of order ${order.id} after a failed refund: ${(revertError as Error)?.message}. The order stays Cancelled with a pending refund for manual settling.`,
          );
          await alertAdminsRefundNeedsManual(
            order,
            "The refund failed and the cancellation could not be undone, so the refund cannot settle itself.",
          );
        }
        if (undoState.outcome === "reverted") {
          // The undo puts the row back as it was, and on a row whose committed figure already
          // covered the order that includes a debt this cancellation neither created nor settled:
          // 300.00 committed with 200.00 settled comes back as a Paid order with no refund status,
          // and every reader that prices a refund answers 0 for a statusless row. Parking it here
          // is what keeps the money owed from having no status, no queue and no figure - the sweep
          // selects it, the queue prints it, and a person settles it if the retries do not.
          const debt = revertedCancelDebtArms(order);
          if (debt) {
            try {
              // Pinned to the row the undo just restored: the figures it was priced from, and the
              // absence of a status, which is what the undo wrote. A row that moved in between is
              // not this write's to price, and a person is told instead of it being written blind.
              const parked = await prisma.orders.updateMany({
                where: {
                  id: orderId,
                  status: order.status,
                  // Both optional columns go through `unset`, not a bare null: a plain null filter
                  // matches nothing on Mongo for a row where the field was never written, and the
                  // point of this pin is to land on the row the undo restored.
                  AND: [unset("refundStatus"), unset("refundOwedMinor")],
                  ...sameNumberAsRead("refundedMinor", order.refundedMinor),
                  ...sameNumberAsRead("refundSettledMinor", (order as any).refundSettledMinor),
                },
                data: {
                  // Manual, not pending. The provider refused this refund, so a retry is not the
                  // next move - a person is - and `manual` is a state the refund queue's own
                  // order-side arm lists (REFUND_QUEUE_LISTED_STATUSES). Pending would be worse than
                  // useless here: the reconcile sweep selects Cancelled rows with pending or
                  // unverified, and this row goes back to its pre-cancel status, so a pending
                  // parked row would be on no clock and in no queue - visible to a reader and
                  // reachable by nobody, which is the defect this write exists to close.
                  refundStatus: "manual",
                  // The cancellation was undone and this row's refusal went with it: the manual
                  // obligation written here is the pre-cancel one restored, and no provider refused
                  // it. The stamp that recorded the refused cancellation attempt is an earlier
                  // attempt, so it is cleared rather than left to pair with this state.
                  refundProviderRefusedAt: null,
                  // No refusal belongs to the obligation this write restores: the pre-cancel one
                  // had none, so the kind is null like every other row that never had a refusal.
                  refundRefusalKind: null,
                  refundOwedMinor: debt.owedMinor,
                  refundOwedSource: "cap",
                  refundSettledBaseMinor: debt.baseMinor,
                  refundNote:
                    "The refund this cancellation asked for was refused and the order was put back as it was. The order had already committed more than it has sent, so the rest is still owed: a person has to settle it.",
                  updatedAt: new Date(),
                },
              });
              if (parked.count !== 1) {
                logger.error(
                  `Order ${order.id}: the cancellation was undone and ${debt.owedMinor} minor units are still owed on it, but the row moved before the debt could be recorded. Nothing was queued for it; a person has to price the refund from the order.`,
                );
                await alertAdminsRefundNeedsManual(
                  order,
                  "The refund failed and the cancellation was undone, but the money the order still owes could not be recorded, so nothing will retry it.",
                );
              }
            } catch (parkError: any) {
              logger.error(
                `Order ${order.id}: the cancellation was undone and ${debt.owedMinor} minor units are still owed on it, and recording the debt failed: ${parkError?.message}. A person has to price the refund from the order.`,
              );
              await alertAdminsRefundNeedsManual(
                order,
                "The refund failed and the cancellation was undone, but the money the order still owes could not be recorded, so nothing will retry it.",
              );
            }
          }
          return sendApiError(
            res,
            502,
            "The refund could not be processed, so the order was not cancelled. Please try again or contact support.",
          );
        }
        if (undoState.outcome === "changed-elsewhere") {
          return sendApiError(
            res,
            502,
            "The refund could not be processed and the order was changed in the meantime, so it was left as it is. Please contact support.",
          );
        }
        return sendApiError(
          res,
          502,
          "The refund could not be processed and the cancellation could not be undone. The order stays cancelled with the refund marked for manual settling; please contact support and we will finish it by hand.",
        );
      } else {
        // Unreachable while every answer is classified above, and a compile error
        // the day one is added: an answer nobody handled must never fall through
        // to the write below, which would record a refund status nobody decided.
        const unhandled: never = refundAnswer;
        logger.error(`Order ${order.id}: unhandled refund answer ${String(unhandled)}; the cancellation stands and the refund stays pending.`);
        await notifyCancellation(order, req.user.id, "pending", by);
        return res.status(200).json({
          success: true,
          message: cancelledMessage("pending", order, by, refundMethodFor(order)),
          refund: { refunded: false, pending: true },
        });
      }
    }

    // A cash on delivery order has nothing to refund, so it records no refund
    // status at all: "manual" on one of those reads as a refund a person still
    // has to settle, and nothing was ever taken.
    // Three outcomes, not two: a refund the provider accepted but has not settled
    // is "pending", which the reconcile job keeps checking, and only a refund
    // that was never attempted (no intent on record, or a method with no refund
    // implemented) is "manual".
    // Cash that was collected is money a person hands back: it is a refund the
    // shop owes, so it keeps a status the queue and the sweep read. Writing null
    // here told the buyer there was nothing to refund and left refundOwedMinor
    // set on a row no job looks at again - a debt with no owner. Cash that was
    // never collected records nothing, which is what null is for.
    // The loss is asked before the payment method is. The cash-on-delivery arm answered
    // "manual" for a paid order without asking it, so a COD order carrying a loss marker wrote
    // a hand refund, its cap and a refund_committed event in the same transaction that answered
    // the buyer "no refund is owed: the bank already returned this payment" (7505-7517). Three
    // of those four said a refund was owed and the one the buyer reads said it was not. Once the
    // bank has taken the money back nothing is owed on either payment method, so the loss decides
    // first and the payment method decides only what is owed when there is no loss.
    // Whether the provider answered that it will not send this refund. Only that answer lets the
    // buyer be told an automatic attempt was made and failed: the other `manual` arms either asked
    // nothing (`no-provider`) or asked and heard nothing back (`provider-unreadable`), and this door
    // has no case behind it, so `refundFailed` had nothing to read the fact from before.
    // The send's answer only. A returned `manualReason: "provider-unreadable-permanent"` is the
    // pre-flight `refunds.list` read answering permanently - a refused check, where no attempt was
    // sent - so it writes a manual row that says the check was refused, and no stamp. Only the
    // send's own refusal means an attempt was made and answered.
    refundRefusedByProvider =
      refundRefusedByProvider || refundResult?.manualReason === "provider-refused-send";
    const refundStatus = lossRecorded
      ? null
      : !totalReadsAsMoney
        ? "manual"
        : isCashOnDelivery
        ? nothingWasPaid
          ? null
          : "manual"
        : refundResult?.refunded
          ? "refunded"
          : refundResult?.pending
            ? "pending"
            : "manual";
    // The row is what the buyer's page, the refund queue and a case all read, so
    // a write that did not land is not a log line: the money moved and the order
    // says nothing about it, and a case on this order can still decide a refund
    // of its own. The outcome itself is unchanged - it is what the provider did,
    // not what the row says - so the notices below still go out; what is added is
    // a person who has to write the record down.
    let refundRecorded = true;
    // The log entry that says what the columns below say.
    //
    // `refund_committed` is the vocabulary's word for money the shop has decided it owes and
    // has not sent: the fold reads it as the refund window it names and prints no figure, because a
    // commitment is not money that moved. It had no writer until now, which is why a
    // cancelled order whose refund the queue is holding folded to `paid` - the buyer's own
    // money line said the shop had their payment while a person still owed it back, and
    // nothing in the order's log contradicted that.
    //
    // Only the two arms that leave the money owed name it here. The settled arm's
    // `refund_settled` is written by `raiseRefundedMinorToTotal` below, together with the figure
    // that event describes, so the log and the column are one write rather than two: this route
    // used to write the figure absolutely and append nothing, which is why a cancelled order whose
    // refund the provider had settled folded to `paid`.
    const committedEvent = refundStatus === "manual" || refundStatus === "pending"
      ? ({ refundedMinor }: { refundedMinor: number }): OrderEventInput => ({
        orderId,
        kind: "refund_committed",
        // Whoever ended the order, which is the actor the cancellation claim recorded.
        actorType: opts.asAdmin ? "admin" : "buyer",
        actorId: req.user?.id ?? null,
        // The position this cancellation was recorded from, so a cancellation the
        // provider's refusal reverted and a later one are two facts rather than one
        // retried: the second is a new commitment, and a key built from the kind alone
        // would make it read as a duplicate of the first and append nothing.
        discriminator: "cancel",
        position: "rowVersion",
        data: {
          // The increment this cancellation commits, which is the figure a person hands
          // back - not the order's total. The claim below raises `refundedMinor` from what
          // the row carried to the total, so the money this event commits is the
          // difference, and it is the same expression the row's own `refundOwedMinor` is
          // written with: an order carrying a partial commitment is cancelled owing the
          // remainder, and two cancellations across a revert then sum to the column rather
          // than doubling it.
          //
          // Priced from the figures the columns are priced from, never from the route's
          // own read: the two are one instant, so the log and the column cannot commit
          // different amounts (row 1300).
          //
          // Omitted on the arm whose total prices no refund: `total - refundedMinor` on a total
          // of zero or below is not a commitment, and on the unpriceable shape it is NaN - the same
          // invented figure the
          // row below refuses to carry. The fold reads this event for the money state it names,
          // not for an amount, so the commitment survives without one.
          ...(totalReadsAsMoney ? { amountMinor: Math.max(0, totalMinor - refundedMinor) } : {}),
          // Which window committed it: the column's own word, under the name every other writer of
          // this event uses. The case decision and the reinstatement write `window` and the fold
          // reads that key, so a second name here would be a vocabulary the fold has to learn twice
          // - and the arm would answer `refund_pending` for a cancellation whose refund a person
          // owes, which is the sentence this row exists to stop. One name, one reader.
          window: refundStatus,
        },
      })
      : undefined;
    // What the record write says about the money, in the two shapes this route can be in.
    //
    // A cash on delivery order records nothing: nothing was ever taken, so a refundedMinor on it
    // would read as money committed that never existed.
    //
    // The second shape is the arm whose total prices no refund, and it is not a louder version of
    // the first: there is no figure to write. `total - refundedMinor` on a total of zero or below
    // prices nothing, and on an unpriceable one it is NaN, which is not a cap - `refundStillOwedMinor` answers NaN for it, the queue prints the
    // row with no amount, and a settle has nothing to send. So the status is the whole of the
    // write, plus the cleared cap and the sentence that says where the figure comes from instead.
    // `refundedMinor` is left alone rather than written null: a row can already carry money that
    // really went back, and that column is the cap the next decision reads.
    const refundRecord = ({ refundedMinor, refundSettledMinor }: { refundedMinor: number; refundSettledMinor: number }) => {
      // The status and this door's own attempt, in one write: a stamp means the attempt this door
      // just made was refused, and a null means it was not. Nothing here says the field is cleared
      // elsewhere - the settles leave it alone on purpose, so a row paid back afterwards still
      // carries the stamp, and the column is history rather than a claim about the refund now
      // (prisma/schema.prisma, read through `providerRefusedRefund`). A refusal is only ever the
      // `manual` status: a `refunded` or `pending` answer is the provider agreeing to send it.
      const refusedAt = refundStatus === "manual" && refundRefusedByProvider ? new Date() : null;
      // The same answer as the stamp, said positively. The buyer's line, the queue's note and the
      // withheld confirm control all read this column through `refundRefusalKindOf`.
      //
      // TWO REFUSALS REACH THIS WRITE, and only one of them sets the stamp. A send this door made
      // and the provider refused sets it. A provider that will not let its refund-state record be
      // read permanently does not - nothing was sent - and it arrives here as a RESULT from
      // `processRefund`, not as a throw, so the catch's own check arm (`:10309`, writing the kind at
      // `:10355`) is never reached:
      // same provider answer, same door, two paths, and only the throw path had an arm. That is how
      // a cancelled order reached the refund queue with no note and the operator with no caveat.
      //
      // The reason is read from the result the arms already store, and mapped here, in the one place
      // that turns a reason into a kind - a second mapping somewhere else is how an enum ends up with
      // a value one site writes and another never does.
      const manualReason = refundResult?.manualReason ?? null;
      const refusalKind = refusedAt
        ? "refused_send"
        : refundStatus === "manual" && manualReason === "provider-unreadable-permanent"
          ? "refused_check"
          : null;
      // The provider's last reading, in the vocabulary the column takes, and the age of it. The
      // probe above is the only arm that read the provider itself; a send that answered answers by
      // its own result. Nothing is written when neither happened - a reason says why a person is
      // needed, not what the provider holds.
      //
      // The exception is a reason that means the provider was ASKED and gave no usable state. The
      // send returns `manual` with one of those when its own pre-flight `refunds.list` did not answer
      // (processRefund.ts:358-405) - a return rather than a throw, so the catch above, and its own
      // check, never run and the row lands here. Null would say nobody asked, which is the opposite.
      // The list is `MANUAL_REASONS_WITHOUT_A_STATE` in `packages/utils/refund-manual-reason.ts`, the
      // one place that answers this: the sweep's `providerStateOnHandOver` reads the same table, so
      // the doors cannot answer one provider reading differently. A read time is written with it because the write below
      // dates every non-null reading. None of these is a refusal, so `refusalKind` stays null.
      const providerReading =
        refundProviderStateRead ??
        (refundResult?.refunded
          ? "succeeded"
          : refundResult?.pending
            ? "inflight"
            : refundStatus === "manual" && manualReasonHasNoState(manualReason)
              ? "unknown"
              : null);
      if (!refundStatus) return { refundStatus, refundProviderRefusedAt: refusedAt, refundRefusalKind: refusalKind };
      if (!totalReadsAsMoney) {
        return {
          refundStatus,
          refundProviderRefusedAt: refusedAt,
          refundRefusalKind: refusalKind,
          // The provider's last reading, written with the status even on the arm whose total prices
          // no refund: the figure is what this arm cannot write, not the reading. Null is a reading
          // too - it says nobody asked - so both keys are always here.
          refundProviderState: providerReading,
          refundProviderReadAt: providerReading !== null ? new Date() : null,
          refundOwedMinor: null,
          refundSettledBaseMinor: null,
          refundNote: isCashOnDelivery
            ? "The buyer paid in cash, so a person has to hand the cash back and record it. The total on this order does not price a refund, so the amount has to be priced from the payment record."
            : opts.asAdmin
              ? `An operator cancelled this order: ${operatorReason}. The refund needs a person. The total on this order does not price a refund, so the amount has to be priced from the payment record.`
              : "The buyer cancelled: the refund needs a person. The total on this order does not price a refund, so the amount has to be priced from the payment record.",
        };
      }
      return {
        refundStatus,
        refundProviderRefusedAt: refusedAt,
        refundRefusalKind: refusalKind,
        refundProviderState: providerReading,
        refundProviderReadAt: providerReading !== null ? new Date() : null,
        // Not the settled arm. That arm's figure is raised by `raiseRefundedMinorToTotal` after
        // this write, and an absolute figure here is the write that lowers a row a case decision
        // has already refunded past its total: a case records what the provider actually paid, so
        // `refundedMinor` can sit above the order's total, and the buyer cancelling afterwards used
        // to cut it down to the total - the seller's net revenue then read higher than the money
        // that went back.
        //
        // So the arm that can see such a row writes no figure at all rather than a smaller one.
        // Above the total the column already holds the money that went back and there is nothing
        // left to commit, while the rest of this record - the status, the cap of zero, the base the
        // cap is measured from - still lands, so the row is still listed in the refund queue and
        // still a person's to read. It is the omission the obligation writer already makes, though
        // not on the same condition: `recordRefundObligation` (order-refund-record.ts:497-509)
        // withholds the figures whenever any refund figure on the row is above zero and writes only
        // `refundStatus: "pending"`, because that write is closing a window and pricing nothing;
        // this write withholds only when `refundedMinor` is above the total, because below the
        // total the cancel is the writer that commits the rest, which the control case pins. The
        // reason is shared and the rule is not. A figure restated from the total writes a complete
        // refund over a partial one. A refusal here would stop the buyer's cancellation to protect
        // a column that does not need to move, which is the wrong trade on a buyer's own action.
        ...(refundStatus === "refunded" || refundedMinor > totalMinor ? {} : { refundedMinor: totalMinor }),
        ...(isCashOnDelivery
          ? { refundNote: "The buyer paid in cash, so a person has to hand the cash back and record it." }
          : {}),
        // What a person still has to send, written with the status. This
        // is the path that puts a card refund in the queue every day, and
        // without it every new row lands with no amount recorded. A pending
        // refund carries it too: a pending refund that stops retrying is
        // listed by the queue, and the money is not back either.
        // Priced by this route from the row, not chosen by a person; absent wherever the figure is,
        // so a row with no cap never claims a source for one.
        refundOwedMinor:
          refundStatus === "manual" || refundStatus === "pending"
            ? Math.max(0, totalMinor - refundedMinor)
            : null,
        ...(refundStatus === "manual" || refundStatus === "pending" ? { refundOwedSource: "cap" } : {}),
        // Written with the cap and cleared with it, from the same row the cap came
        // from: a base read separately is a second instant (row 1300).
        refundSettledBaseMinor:
          refundStatus === "manual" || refundStatus === "pending" ? refundSettledMinor : null,
        // A settled refund clears the sentence the cancellation claim wrote
        // about a refund that was still waiting. Left on the row it outlives
        // the refund and reads as current on every surface that shows it.
        ...(refundStatus === "refunded" ? { refundNote: null } : {}),
      };
    };
    try {
      const recorded = await recordRefundOnOrder(
        orderId,
        { refundedMinor: order.refundedMinor, refundSettledMinor: (order as any).refundSettledMinor },
        refundRecord,
        // The root client: `recordOrderEventIn` opens the transaction the columns and the
        // event are written in, so there is no handle to pass here.
        undefined,
        committedEvent,
      );
      if (recorded === "settled-elsewhere") {
        refundRecorded = false;
        logger.error(
          `Order ${order.id}: the order now records a settled refund, so the ${refundStatus} answer was not written over it. A person decides which of the two is true.`,
        );
      } else if (recorded === "moved") {
        refundRecorded = false;
        logger.error(
          `Could not record the refund status of order ${order.id}: the row moved under the write. The refund is ${refundStatus ?? "not recorded"} at the provider and the order does not say so.`,
        );
      }
    } catch (recordError: any) {
      refundRecorded = false;
      logger.error(
        `Could not record the refund status of order ${order.id}: ${recordError?.message}. The refund is ${refundStatus ?? "not recorded"} at the provider and the order does not say so.`,
      );
    }

    // The settled arm's figure, raised rather than assigned, and the event that describes it.
    //
    // The refund the provider settled is money that moved, so the column rises by what has not been
    // counted and the marker rises with it: `raiseRefundedMinorToTotal` re-reads the row inside the
    // transaction and adds only the difference, which is what keeps a row a case decision has already
    // refunded past its total from being cut down to the total. The provider's refund id goes with the
    // raise, so the `refund_settled` event it appends carries the identity of the money and a refund
    // this order has already counted is refused instead of added twice.
    if (refundStatus === "refunded" && refundRecorded) {
      try {
        const raised = await prisma.$transaction(async (tx: Prisma.TransactionClient) =>
          raiseRefundedMinorToTotal({
            tx,
            orderId,
            totalMinor,
            paymentIntentId: order.paymentIntentId ?? null,
            // Two pins, and the second is the one that costs money if it is missing.
            //
            // The status is what this route just wrote, so it says the row is still the one this
            // cancellation settled. The marker is what the door priced from - `refundOnRecord` read
            // this row before the claim and before the provider round trip, and the provider then
            // moved the figure the door computed. The raise re-reads the row inside its own
            // transaction, so without this pin a marker that moved during that round trip is simply
            // accepted: the send moves 10000, the re-read finds 4000 already settled, and the write
            // records an increment of 6000 with a `refund_settled` event of 6000. The ledger then
            // counts less than the provider sent, the marker stays low, and a later refund can ask
            // for money the buyer already has. Pinned, that write misses and the raise reports a
            // conflict instead of under-counting it silently.
            guard: {
              refundStatus: "refunded",
              ...sameNumberAsRead("refundSettledMinor", (order as any).refundSettledMinor),
            },
            refundIds:
              typeof (refundResult as any)?.refundId === "string" ? [(refundResult as any).refundId] : undefined,
          }),
        );
        if (!raised.ok && isBenignRaiseMiss(raised.reason)) {
          // The money is on the row already and this call found out rather than added it: counted
          // as a movement with no provider id, named in the settled list, or recorded by the
          // `charge.refunded` webhook while the provider call was in flight. No alert and no
          // repair - nothing moved, nothing is owed, and telling a person to price it again would
          // send them to re-record money the order already has.
          //
          // This is the arm the row was filed for. The race used to reach the error and the alert
          // below, and an alert that fires on an ordinary race is an alert nobody reads.
          logger.info(
            `Order ${order.id}: the provider refund was already recorded on the order (${raised.reason}); the figure was left as it stands and no one needs to price it.`,
          );
        } else if (!raised.ok) {
          refundRecorded = false;
          logger.error(
            `Order ${order.id}: the refund settled at the provider and the order's refunded figure was not raised, because the row moved under the write. A person has to price it from the payment record.`,
          );
        }
      } catch (raiseError: any) {
        refundRecorded = false;
        logger.error(
          `Order ${order.id}: the refund settled at the provider and raising the order's refunded figure failed: ${raiseError?.message}. A person has to price it from the payment record.`,
        );
      }
    }

    // A card (or any other provider) order that could not be refunded
    // automatically needs a person, and that person has to hear about it.
    if (refundStatus === "manual") {
      // The provider's words are the reason for a card refund; for cash there is
      // no provider answer to quote, and "COD order - no payment to refund" on a
      // row where the cash was collected is the wrong reason for a person to act
      // on.
      await alertAdminsRefundNeedsManual(
        order,
        isCashOnDelivery
          ? totalReadsAsMoney
            ? "The buyer paid in cash, so a person has to hand the cash back and record it."
            : "The buyer paid in cash, so a person has to hand the cash back and record it. The total on this order does not price a refund, so the amount has to be priced from the payment record."
          : refundResult?.message,
      );
    }
    // Cash on delivery records no refund status at all, so there is nothing this
    // write was supposed to say and no record to repair.
    if (!refundRecorded && refundStatus) {
      await alertAdminsRefundNotRecorded(order, refundStatus);
    }

    // What happened to the money decides both what is recorded above and what
    // the buyer is told, in their notification and in the toast; the two used to
    // disagree. A card refund that landed in "manual" was recorded as such and
    // the admin was alerted, while the buyer was told we were still checking
    // automatically, which no job does. "none" now means cash on delivery only:
    // a card order with no intent on record still had a payment attempted from
    // the buyer's side, and a person is settling it, so it is not "nothing was
    // paid".
    // The send returned rather than threw, and its own answer says the provider could not be read.
    // The state that comes out of that is the state a person settles, but the READ failed, so the
    // buyer must not be told the money will be sent back: it may already have gone.
    const refundUnreadable = (refundResult as any)?.manualReason === "provider-unreadable";
    const outcome: "refunded" | "pending" | "manual" | "none" =
      refundStatus === "refunded"
        ? "refunded"
        : refundStatus === "pending"
          ? "pending"
          : refundStatus === "manual"
            ? "manual"
            : "none";

    // Who is acting, for both records this handler writes: the seller's notice
    // and the audit row below. `req.user` is the operator because isAdmin has
    // already made it so, including the case this used to get wrong - an admin
    // bearer behind a live buyer cookie, where the buyer is the primary identity
    // until isAdmin fills `req.user` from `req.admin`.
    //
    // No fallback to `req.admin`, and not because it would be dead: on the
    // buyer's own route (cancel-order, hasUserAccount) a buyer cookie plus an
    // admin bearer made the fallback file the seller's notice under the admin
    // while the message said the buyer cancelled. Reading `req.user.id` files it
    // under the buyer, who is who cancelled. On the admin routes the fallback was
    // dead - isAdmin has already made `req.user` the operator - so the same line
    // was dead there and wrong here, and both directions show up in a probe.
    const actorId = req.user.id;

    // The seller finds out from the buyer's notification, not from us: their
    // dashboard, their stock and their payout all change without a word.
    await notifyCancellation(order, actorId, outcome, by, refundRecorded, refundUnreadable);

    // The operator's action is recorded as an admin action, with the id of the
    // order and what the money did. The reason itself stays on the order: the
    // audit collection keeps only fixed-vocabulary values, by design.
    if (opts.asAdmin) {
      // The same `actorId` the seller's notice was filed with: the operator
      // isAdmin settled on. This is the row asked about first when a refund is
      // disputed, so it names the person who did it, not the order's buyer.
      await writeAuditLog({
        actorType: "admin",
        actorId,
        action: "order.cancelled_by_operator",
        targetType: "order",
        targetId: order.id,
        metadata: { refundStatus: refundStatus ?? "none" },
      });
    }

    // The toast and the order page's refund line are read on the same screen, and in
    // one branch they said opposite things: the refund landed and the order's record
    // of it did not, so the message above says the refund is being confirmed while
    // this object still says the money went back - and the page builds its refund
    // line from this object. So the object carries the buyer's outcome in that
    // branch, and the page reads it before `refunded` (row 599). A reload shows
    // neither, because the row has no refundStatus; alertAdminsRefundNotRecorded is
    // what repairs the record, and this only stops the response contradicting
    // itself until it does.
    const buyerOutcome: BuyerRefundState =
      !refundRecorded && outcome === "refunded" ? "pending" : outcome;
    return res.status(200).json({
      success: true,
      message: lossRecorded
        ? CHARGEBACK_LOSS_NO_REFUND_NOTE
        : cancelledMessage(outcome, order, by, refundMethodFor(order), !refundRecorded, refundUnreadable),
      refund:
        buyerOutcome !== outcome && refundResult
          ? { ...refundResult, buyerOutcome }
          : refundResult,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * An operator cancelling a buyer's order, through the same cancellation the buyer
 * uses: same claim, same restock, same coupon release, same refund and the same
 * guards, so the two can never both reach the refund. What it adds is the reason
 * on the order and an audit row naming the admin.
 */
/**
 * Close a delivered cash order whose cash was never collected.
 *
 * The receipt sweep stops auto-confirming a delivered cash order once it is held, which leaves a
 * shape with no exit: not reminded into a payment that is not coming, not confirmed, and not
 * cancellable - `NON_CANCELLABLE_DELIVERY_STATUSES` includes "Delivered" and both cancel doors
 * check it, so an ordinary cancellation refuses these on purpose. That refusal is right and this
 * route does not weaken it: the parcel arrived, so this is not a cancellation of a sale that never
 * happened, it is a close of one whose money did not.
 *
 * What it writes is the existing `order_closed` fact, which sets the status and leaves the delivery
 * step alone (`applyOrderEvent`, order-state.ts:493-494) - the parcel stays Delivered, so the
 * buyer's page keeps saying it arrived (S2's `wasDelivered`). It writes no refund columns: a cash
 * order that was never paid has nothing to give back, and `order-cancel.ts`'s paid-only branch is
 * the same rule on the other door. The money state stays `unpaid`, and under a cancelled headline
 * the payment block prints no money sentence at all (`payment-copy.ts:79`), so the page neither
 * demands nor denies a payment: nothing there tells the buyer they paid something they did not.
 *
 * Reached by a person, never by the system. The sweep only knows the buyer never confirmed, which
 * is the hold itself; a system close would be that same automatic outcome on a slower clock, and
 * the whole point of the hold is that a machine should not decide the cash did not arrive. The
 * seller knows, so the seller may close it, and an operator may too. The reason is required
 * because it is the only record of what happened to the cash.
 */
export const closeUncollectedCodOrder = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = pathParam(req, "orderId");
    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";
    if (!reason) {
      return next(
        new ValidationError(
          "Say why this order is being closed. The reason is the only record of what happened to the cash."
        )
      );
    }

    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        // The close notice names the order to the buyer, so it carries the number.
        orderNumber: true,
        userId: true,
        shopId: true,
        status: true,
        deliveryStatus: true,
        paymentMethod: true,
        refundStatus: true,
        deliveryDisputedAt: true,
        fundsFrozenAt: true,
        openCaseId: true,
        cashRemittedAt: true,
        stateVersion: true,
      },
    });
    if (!order) return next(new NotFoundError("Order not found with this id!"));

    // The shop's own seller, or an operator. A buyer has their own route for a delivery problem,
    // and it does not close the order.
    if (req.role === "seller") {
      const shop = await prisma.shops.findUnique({
        where: { sellerId: req.seller.id },
        select: { id: true },
      });
      if (!shop || order.shopId !== shop.id) return res.status(403).json({ message: MONEY_REFUSALS.orderNotFromThisShopAction });
    } else if (req.role === "user") {
      // A buyer is a known kind, and this step is the shop's. The unknown-kind sentence below is
      // for the arm that has no kind at all, and it would be false here.
      return res.status(403).json({ message: MONEY_REFUSALS.buyerOnShopOnlyAction });
    } else if (req.role !== "admin") {
      return res.status(403).json({ message: MONEY_REFUSALS.accountKindUnknownAction });
    }

    // Every refusal this door makes, in one place: the seller's screen is handed the same
    // answer, so the button and the route cannot disagree about which rows are open.
    // `uncollected-cod-close.ts` owns the order of the checks and the sentences.
    const refusal = uncollectedCodCloseRefusal(order);
    if (refusal) {
      return refusal.status === 400
        ? next(new ValidationError(refusal.message))
        : sendApiError(res, 409, refusal.message);
    }

    const closed = await withOrderEvent(
      prisma,
      {
        orderId: order.id,
        kind: "order_closed",
        // The first writer of `seller` in this tree: the seller's own screen is where the cash
        // that never arrived is known, and the page's "who cancelled" line reads this field.
        actorType: req.role === "admin" ? "admin" : "seller",
        actorId: req.user?.id ?? req.seller?.id ?? null,
        // Positioned on the status it was read from, like every other transition key: a second
        // call after the close matches nothing on the claim below, and a row that somehow came
        // back would write a second, differently keyed fact rather than a duplicate.
        discriminator: `close-uncollected-cod:${order.status}`,
        position: "rowVersion",
        data: { reason, cause: "cod_uncollected" },
      },
      {
        // Everything this decision read, pinned: the two states the gate above read (still waiting
        // on the cash, still delivered), the method it read, and the four absences it refused on.
        // A buyer confirming, a refund landing, a dispute opening, a case taking the money or a
        // courier's remittance arriving between that read and this write makes the claim match
        // nothing rather than closing an order whose decision somebody else now owns - or one whose
        // cash has already been collected.
        where: {
          id: order.id,
          status: "Pending",
          deliveryStatus: "Delivered",
          paymentMethod: order.paymentMethod,
          AND: [
            unset("refundStatus"),
            unset("deliveryDisputedAt"),
            noCaseHoldsTheMoney(),
            unset("cashRemittedAt"),
          ],
        },
        // No refund columns: nothing was collected. No deliveryStatus: the parcel arrived, and
        // `order_closed` is the event that ends an order without unsaying that.
        data: { status: "Cancelled", updatedAt: new Date() },
      }
    );

    if (closed.count !== 1) {
      return sendApiError(res, 409, "The order changed while this was open. Reload and try again.");
    }

    logger.info(
      `[order] Closed order ${order.id} as an uncollected cash order (${req.role}): ${reason}`
    );

    // The buyer is told the order ended and that nothing was charged. Not that a payment is due:
    // there is none, and this is the one sentence that would make them think there is.
    try {
      await prisma.notifications.create({
        data: {
          title: "Order closed",
          message: `Order ${orderReferenceOf(order)} was closed. Nothing was charged for it.`,
          creatorId: req.user?.id ?? req.seller?.id ?? order.id,
          receiverId: order.userId,
          redirect_link: `/order/${order.id}`,
        },
      });
    } catch (notifyError) {
      // The close is the fact and it is committed. A failed notice is reported and does not
      // pretend the close did not happen.
      logger.error(
        `Order ${order.id} was closed as an uncollected cash order but the buyer could not be told: ${(notifyError as Error)?.message}`
      );
    }

    return res.status(200).json({
      success: true,
      message:
        "The order is closed. Nothing was charged for it, the parcel still shows as delivered, and the buyer has been told.",
    });
  } catch (error) {
    return next(error);
  }
};

export const adminCancelOrder = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  // The flag can never be reached from a request: the route names this function
  // once and passes it here. But the invariant it relies on - that the caller is
  // an admin - lives in the route's middleware, one file away. Checking it where
  // the flag is read keeps the wrapper safe to reuse, and turns a convention
  // between two files into something this function enforces itself.
  //
  // The check is on `req.user`, the identity the records below are filed
  // against. `req.role` is not enough: it is "admin" from whichever token was
  // primary, so if isAdmin stopped filling `req.user` from `req.admin`, a buyer
  // primary would pass this guard and have the audit row named after them.
  if (req.user?.role !== "admin") {
    return res.status(403).json({ success: false, message: MONEY_REFUSALS.operatorOnlyAction });
  }
  return cancelOrder(req, res, next, { asAdmin: true });
};

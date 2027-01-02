// The case routes. Every refusal names its reason, because the buyer and the
// seller are shown why: a dead button with no sentence is what this replaces.
//
// A failure that is not the caller's fault goes to next(error), not back as a
// message: the error middleware logs it with the request, answers the client a
// generic 500, and keeps Prisma's text (a file path, a code excerpt) on the
// server. Answering error.message here put that text on an admin's screen.
import { stateOf } from "@packages/utils/refund-in-flight";

import { handPayoutBlockedByDispute } from "@packages/utils/reconciliation-chargeback";
import { unclearedDriftWhere } from "@packages/utils/payment-drift";
import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import { Prisma } from "@prisma/client";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { caseUnreadableMessage } from "@packages/error-handler/unreadable-record";
import { conversionFieldOf, conversionValueOf } from "../../utils/conversion-failure";
import { readCasePage, type UnreadableCaseDocument } from "../../utils/case-page-read";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";
import { HAND_PAYOUT_SECOND_CASE_MESSAGE } from "../../utils/case-refusal-messages";
import { handPayoutMemoForOrder, handPayoutRecordedFactsForCase, handPayoutRecordedForOrder, handPayoutReferenceForCase, type HandPayoutMemo } from "../../utils/case-hand-payout";
import {
  CASE_TYPES,
  adminRequestDueAt,
  caseEligibility,
  caseDecisionRefundEventId,
  caseGeneration,
  caseRefundKey,
  caseUnlockAt,
  caseWindowClosesAtForOrder,
  refundLimitAtForOrder,
  canTransition,
  buyerReasonSentence,
  DECIDED_CASE_STATUSES,
} from "../../utils/case-rules";
import { findOrderCaseId, findOrderCasesWithStatus, helpRequestRefusal, orderReturnWindowDays } from "../../utils/order-support";
import { countOrderCasesWhere, readOrderCases, readWaitingCaseIds } from "../../utils/order-case-rows";
export { orderReturnWindowDays } from "../../utils/order-support";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { sameOptionalValueAsRead, unset } from "@packages/libs/mongo/unset";
import { findOrCreatePairConversation } from "@packages/utils/pair-conversation";
// The day the buyer is told their case was opened is the marketplace's day, not the UTC one: the
// sentence printed `toISOString().slice(0, 10)`, which names the previous day for a case opened
// after local midnight in Cairo (00:30 on the 10th is 22:30 on the 9th in UTC), and the buyer reads
// that day back to whoever answers the case.
import { formatDay } from "@packages/utils/date";
import { CASE_NOTE_MIN_CHARS, CASE_NOTE_TOO_SHORT, CASE_NOTE_TOO_SHORT_TO_OPEN, PAYOUT_NOTE_TOO_SHORT, payoutNoteIsASentence } from "@packages/utils/case-note";
import { CASE_OPEN_REFUSALS } from "../../utils/case-open-refusals";
import {
  CASE_NOTE_ACCEPTING_STATUSES,
  isCaseNoteRefusedStatus,
  type CaseNoteRefusedStatus,
} from "@packages/utils/case-status";
import {
  isStoredCasePhotoPath,
  signedCasePhotoUrl,
  uploadCasePhoto,
  deleteCasePhoto,
  type StoredCasePhoto,
} from "@packages/libs/imagekit/case-photos";
import { isValidImageBase64 } from "@packages/libs/validation/validateImageBase64";
import { notifySellerOfHelpRequest } from "../../utils/help-request-notify";
import {
  announceAsk,
  helpRequestLabel,
  pairConversationForStrict,
  writeBuyerAsk,
  writeSystemLine,
} from "../../utils/case-chat";
import {
  isHelpAnswer,
  readAnswerState,
  recordHelpAnswer,
  announceHelpAnswer,
  helpAnswerLine,
} from "../../utils/help-request-answer";
import { decideCase, setFundsFrozen, settleManualRefund } from "../../utils/case-decision";
import { orderReferenceOf } from "@packages/utils/order-number";
import { orderOpenForACaseArms } from "../../utils/case-order-filters";
import { escalateCaseToAdmin, refusalFollowUp } from "../../utils/case-escalation";
import { screenMessage } from "@packages/chat-guard";
import { pickCaseOwner } from "../../utils/case-owner";
import { orderTotalMinor, refundRecord, refundStatusPromotion, refundedMinorRefusal, releaseRefundedMinor, sameNumberAsRead, settledMarkerFor, withRefundedMinor } from "../../utils/order-refund-record";
import { refundCloseWrite } from "../../utils/refund-close-write";
import { settledRefundMovement } from "@packages/utils/settled-refund-movement";
import { recordOrderEventIn, recordOrderEventOnly } from "../../utils/order-events";
import { SELLER_ENTRY, rowAmountMinor, walletBalanceOf } from "@packages/utils/seller-ledger";
import { COUNTED_TOWARD_CAPS, withdrawalWaitSplitOf } from "@packages/utils/seller-withdrawal";
import { formatEgp } from "@packages/utils/currency";
import { refundStillOwedMinor } from "@packages/utils/order-status";
import {
  heldMinorForShop,
  reservedRefundHoldMinorForShop,
  syncSellerLedgerInTransaction,
} from "../../utils/seller-ledger-write";
import { readShopLedgerWithGaps } from "../../utils/seller-ledger-gap";
import { findLedgerRowsWithoutCreatedAt, isConversionFailure } from "../../utils/seller-ledger-malformed";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { pendingRequestRowsFor } from "../../utils/withdrawal-request-rows";
import {
  reopenRequestNoteRefusalOf,
  reopenRequestRefusalOf,
  reopenRequestRefusalSentence,
  reopenRequestView,
  reopenWindowOf,
} from "@packages/utils/case-reopen-request";

/**
 * The two events the buyer's request writes into the case's log.
 *
 * One list, read by both writers and by the seller's copy of the case: the request is between the
 * buyer and the platform, and the shop's copy leaves it out. The writers name these rather than
 * repeating the strings, so the filter and the writes cannot drift apart. It lives here, not in the
 * shared module, because the shared module is stubbed whole by specs that drive these routes - a
 * constant imported from it reads as undefined under those doubles and throws inside the write.
 */
const REOPEN_REQUEST_EVENT_KINDS = ["reopen_requested", "reopen_refused"] as const;

// One sentence for one fact: the reopen's transaction lost its rows to another writer and nothing
// was written. Two arms reach it - a transaction abort that the server refused, and the status pin
// missing on the case row - and they read the same string because they describe the same thing. It
// lives here so an edit to one cannot leave the other saying something else.
const CASE_MOVED_ON_REOPEN_MESSAGE =
  "That case changed while it was being reopened. Nothing was changed; reload and try again.";

const logger = createLogger("order-service");

/**
 * Another open took the request while this one was reading it. Not a failure:
 * the answer is the same 409 a second open gets, and it is thrown inside the
 * transaction so nothing this one created is left behind.
 */
class CaseAlreadyClaimed extends Error {}

const isCashOrder = (order: any) => !order?.paymentIntentId;


/** The buyer's own order, or nothing. A wrong id and someone else's look the same. */
const ownedOrder = async (orderId: string, userId: string) => {
  const order = await prisma.orders.findUnique({ where: { id: orderId } });
  if (!order || order.isDeleted || order.userId !== userId) return null;
  return order;
};

// The structured close reason is not part of any case route's contract.
//
// It has exactly one reader: the seller's order detail, which reads it only after checking the
// order still records the loss that makes the sentence true (orders.ts:4460-4476). These routes
// return whole case rows, so a column on the model would ride out on the admin queue, the case
// detail and the buyer's open - and a seller's case page would then say "closed after a
// chargeback" on a case whose order has since been reinstated or repriced, which is the false
// sentence the gate exists to prevent. Each of them projects explicitly instead, and the field
// stays where it was checked.
const withoutCloseReason = <T>(row: T): Omit<T, "refundCloseReason"> => {
  const { refundCloseReason, ...rest } = row as any;
  return rest;
};

export const createHelpRequest = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = (req as any).user?.id;
    const { orderId, type, message } = req.body ?? {};
    if (!orderId) return sendApiError(res, 400, "An order is required.");
    if (!(CASE_TYPES as readonly string[]).includes(String(type))) {
      return sendApiError(res, 400, "Choose what went wrong: not received, damaged, not as described, or other.");
    }
    const text = String(message ?? "").trim();
    // Twenty, not five: "باظ" cleared five, and the seller cannot answer a request that
    // does not say what went wrong. The number and the sentence live in
    // @packages/utils/case-note so the form's counter, this refusal and the case-open
    // route's own refusal cannot drift apart.
    if (text.length < CASE_NOTE_MIN_CHARS) return sendApiError(res, 400, CASE_NOTE_TOO_SHORT);

    // The chat guard, at the door a buyer actually walks through. The copy is the guard's own, the
    // same map the socket answers with, so the chat screen and this form can never say different
    // things about the same refusal. Refused here, before the request is created, so the buyer is
    // told what to remove instead of meeting an unexplained failure further down the page.
    const screening = screenMessage(text);
    if (!screening.allowed) return sendApiError(res, 400, screening.reason);

    const order = await ownedOrder(String(orderId), String(userId));
    if (!order) return sendApiError(res, 404, "Order not found.");
    const refusal = helpRequestRefusal(order);
    if (refusal) return sendApiError(res, 409, refusal);

    // The same both-types fallback the open route's gates carry, and this is the one open-case gate
    // in this file that did not have it. A typed filter misses a row whose orderId is a plain
    // string, so the buyer whose order already holds one was told nothing here and went on to ask
    // again - and a second request is the thing that makes a second case possible on a route that
    // claims per request rather than per order.
    const typedOpenCase = await prisma.order_cases.findFirst({
      where: { orderId: order.id, status: { in: ["open", "awaiting_seller"] } },
    });
    const openCase =
      typedOpenCase ??
      ((await findOrderCasesWithStatus(order.id, ["open", "awaiting_seller"])).sort(byOpenedAtAsc)[0] ?? null);
    if (openCase) return sendApiError(res, 409, "This order already has a case open.");

    const now = new Date();
    const helpRequest = await prisma.help_requests.create({
      data: {
        orderId: order.id,
        userId: String(userId),
        shopId: order.shopId,
        type: String(type),
        message: text,
        createdAt: now,
        caseUnlockedAt: caseUnlockAt({
          helpCreatedAt: now,
          type: String(type),
          estimatedDeliveryAt: order.estimatedDeliveryAt ?? null,
        }),
      },
    });

    // The ask opens the thread it is about.
    //
    // The seller's inbox was empty while a request waited on them: the only writer of a
    // chat line outside the two people typing was the seller's own answer, so the ask
    // existed everywhere except where the answer is read. Two rows go in - the buyer's own
    // words as their own message, and the classification as a system label beside it -
    // because the request says two things and a label is not a replacement for a sentence.
    //
    // Best effort, and deliberately outside the request's own write: the request is already
    // created and is the buyer's record of asking, so a conversation that cannot be resolved
    // costs the line and not the request. The lookup is the strict one so that a throw is
    // classified here, as a database failure, rather than being turned into a fact about the
    // shop that the warning below would then state.
    try {
      const thread = await pairConversationForStrict(prisma, {
        userId: String(userId),
        shopId: order.shopId,
      });
      if (thread) {
        const label = helpRequestLabel({
          orderId: order.id,
          type: String(type),
          orderNumber: order.orderNumber,
        });
        const buyerLine = await writeBuyerAsk(prisma, {
          conversationId: thread.conversation.id,
          buyerId: String(userId),
          content: text,
          now,
        });
        const labelLine = await writeSystemLine(prisma, {
          conversationId: thread.conversation.id,
          content: label,
          now,
        });
        await announceAsk({
          userId: String(userId),
          sellerId: thread.sellerId,
          conversationId: thread.conversation.id,
          messageId: labelLine?.id ?? buyerLine?.id ?? "",
          content: label,
          createdAt: now,
        });
      } else {
        logger.warning(
          `Help request ${helpRequest.id} on order ${order.id}: shop ${order.shopId} has no seller row, so there is no thread to open.`,
        );
      }
    } catch (threadError: any) {
      logger.error(
        `Help request ${helpRequest.id} on order ${order.id}: the conversation could not be resolved, so no line was written: ${threadError?.message || threadError}`,
      );
    }

    // The seller has CASE_UNLOCK_HOURS to answer before the buyer may open a
    // case, so they have to hear about the ask. The notice and the stamp are one
    // transaction (see notifySellerOfHelpRequest): a stamp that failed after the
    // notice landed would record "the seller was not told" about a seller who was
    // told. Neither failure costs the buyer their request - it is already
    // created, and it is their record of asking - and a request left unstamped is
    // what the retry sweep in case-sweep.job.ts picks up.
    let notifiedHelpRequest: any = null;
    try {
      notifiedHelpRequest = await notifySellerOfHelpRequest(prisma, {
        helpRequestId: helpRequest.id,
        orderId: order.id,
        shopId: order.shopId,
        type: String(type),
        text,
        userId: String(userId),
      });
      if (!notifiedHelpRequest) {
        logger.warning(
          `Help request ${helpRequest.id} on order ${order.id}: shop ${order.shopId} has no seller to notify.`,
        );
      }
    } catch (notifyError: any) {
      logger.warning(
        `Could not tell the seller about help request ${helpRequest.id} on order ${order.id}: ${notifyError?.message || notifyError}`,
      );
    }

    return res.status(201).json({ helpRequest: notifiedHelpRequest ?? helpRequest });
  } catch (error: any) {
    return next(error);
  }
};

/**
 * The open case and the decided case an order holds, read once for both handlers that ask.
 *
 * `getHelpRequest` and `openCase` carried these thirteen lines byte for byte, including the comment
 * above them, so "already decided" was decided in two places: adding a status to one list and not
 * the other would have one handler answer "already decided" while the other refused with
 * `case_already_open`, on one order, with both comments still claiming to describe one rule.
 *
 * The list itself is not restated here: it is `DECIDED_CASE_STATUSES` in `case-rules.ts`, beside the
 * rule that reads it, and both handlers now resolve through that name. Writing the pair out in this
 * helper would have moved the drift one level down rather than removing it - a maintainer editing
 * the constant would have left both routes on the old pair, and no case could see it.
 *
 * The typed read misses a row whose orderId is a plain string - six live rows hold one, and the
 * partial unique index does not catch the second open either, because it treats a string key and an
 * ObjectId key as different entries. So the miss is asked again in the database's own types. The
 * common path on these routes is an order with NO case, which is also a miss: it pays two extra
 * aggregates, one per gate, not four, because the findMany behind them is skipped when the id list
 * comes back empty. Said plainly because the earlier version of this comment claimed the common
 * path cost nothing, and it does not.
 */
const orderCaseReads = async (orderId: string, typedOpenCase: any) => {
  const openCase =
    typedOpenCase ??
    ((await findOrderCasesWithStatus(orderId, ["open", "awaiting_seller"])).sort(byOpenedAtAsc)[0] ?? null);
  // Row 1185: the order's decided case, so a second one cannot open over a question already
  // answered. Read here rather than inside the rule, which is pure.
  const typedDecidedCase = await prisma.order_cases.findFirst({
    where: { orderId, status: { in: [...DECIDED_CASE_STATUSES] } },
    orderBy: { decidedAt: "desc" },
  });
  const decidedCase =
    typedDecidedCase ??
    ((await findOrderCasesWithStatus(orderId, [...DECIDED_CASE_STATUSES])).sort(byDecidedAtDesc)[0] ?? null);
  return { openCase, decidedCase };
};

export const getHelpRequest = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = (req as any).user?.id;
    const order = await ownedOrder(String(req.params.orderId), String(userId));
    if (!order) return sendApiError(res, 404, "Order not found.");

    const helpRequest = await prisma.help_requests.findFirst({
      where: { orderId: order.id },
      orderBy: { createdAt: "desc" },
    });
    // Read before the branch, because the deadline is a fact about the order rather
    // than about the ask: a buyer who has not messaged the seller yet is the one who
    // most needs the date, and the page prints it instead of an empty space.
    const returnWindowDays = await orderReturnWindowDays(order.id);
    // The deadline, from the rule that refuses the case rather than a second sum here.
    const closesAt = caseWindowClosesAtForOrder(order, returnWindowDays);
    // The other clock, and the only one running on an order with no delivery date at all:
    // the page prints it when there is no window to print, so a buyer is never left with a
    // deadline sentence that names nothing.
    const refundLimitAt = refundLimitAtForOrder(order);
    if (!helpRequest) {
      return res.status(200).json({
        helpRequest: null,
        unlockAt: null,
        canOpenCase: false,
        closesAt,
        refundLimitAt,
      });
    }

    // Read before the rule, not after: an open case on the order refuses another
    // one whatever the request's own flag says, and the answer the buyer reads has
    // to agree with the refusal the route would give.
    const typedOpenCase = await prisma.order_cases.findFirst({
      where: { orderId: order.id, status: { in: ["open", "awaiting_seller"] } },
    });
    const { openCase, decidedCase } = await orderCaseReads(order.id, typedOpenCase);
    const eligibility = caseEligibility({
      order,
      helpRequest,
      openCase,
      decidedCase,
      returnWindowDays,
      now: new Date(),
    });
    return res.status(200).json({
      helpRequest,
      openCase,
      canOpenCase: eligibility.allowed,
      reason: eligibility.reason ?? null,
      // The buyer's sentence for that reason, written once beside the reason
      // itself rather than again in each screen that shows it.
      reasonSentence: buyerReasonSentence(eligibility.reason),
      // Row 221's window: the buyer holding the order reads the date the gate applies.
      closesAt,
      // And the hard limit beside it, because a null window is a real state and the buyer
      // still has one clock: the 180 days the gate refuses on.
      refundLimitAt,
      // Only a locked case is waiting for a date. Every other refusal is waiting for
      // something else - the carrier, an admin, a new order - and the stored
      // caseUnlockedAt (max of the seller's 48 hours and the estimate) would show a
      // date that has already passed, as if waiting would change it.
      unlockAt:
        eligibility.reason && eligibility.reason !== "locked"
          ? null
          : eligibility.unlockAt ?? helpRequest.caseUnlockedAt ?? null,
    });
  } catch (error: any) {
    return next(error);
  }
};

/**
 * The open help requests addressed to this seller.
 *
 * The seller is told about a request by a notification that points here (row
 * 484): a notice with nowhere to answer from is a notice the seller can only
 * read. "Open" means no answer yet. A case on the request does not take it off
 * this list: the case is waiting on the same answer, and hiding the request from
 * the only person who can give it is what let the sweep call a seller silent.
 *
 * It pages (row 494). It used to read the newest fifty and answer with no total,
 * so a shop that fell behind lost sight of the requests that had waited longest -
 * the ones nearest their case window, which is the deadline this screen prints.
 * The order stays newest-first because the newest ask is the one a seller can
 * still answer in time; paging is what puts the older end within reach, and the
 * total is what tells a seller the queue is longer than the page.
 */
export const listSellerHelpRequests = async (req: any, res: Response, next: NextFunction) => {
  try {
    const shop = await prisma.shops.findUnique({ where: { sellerId: req.seller?.id } });
    if (!shop) return sendApiError(res, 404, MONEY_REFUSALS.noShopOnRead);

    const page = Math.max(1, Number(req.query?.page ?? 1) || 1);
    // Fifty is what this list showed before it paged, kept as the page size so a
    // shop that was used to one screen of requests still gets one.
    const limit = Math.min(50, Math.max(1, Number(req.query?.limit ?? 50) || 50));
    const where = {
      shopId: shop.id,
      AND: [unset("sellerFirstReplyAt")],
    };
    const [requests, total] = await Promise.all([
      prisma.help_requests.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.help_requests.count({ where }),
    ]);

    const orderIds = [...new Set(requests.map((row: any) => row.orderId))];
    const orders = orderIds.length
      ? await prisma.orders.findMany({
          where: { id: { in: orderIds } },
          select: { id: true, status: true, estimatedDeliveryAt: true, orderNumber: true },
        })
      : [];
    const orderById = new Map(orders.map((order: any) => [order.id, order]));

    return res.status(200).json({
      requests: requests.map((row: any) => {
        const order = orderById.get(row.orderId);
        return {
          id: row.id,
          orderId: row.orderId,
          // The number the order page shows, so a support agent reading this queue and a
          // buyer reading their order are naming one order with one word.
          orderRef: orderReferenceOf({ id: row.orderId, orderNumber: order?.orderNumber }),
          orderStatus: order?.status ?? null,
          type: row.type,
          message: row.message,
          createdAt: row.createdAt,
          // When the buyer may open a case: the seller's window to answer ends
          // there, so it is the only deadline on this screen worth showing.
          caseUnlockedAt: row.caseUnlockedAt ?? null,
        };
      }),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (error: any) {
    return next(error);
  }
};

/**
 * The seller's answer hands an open case back to a person.
 *
 * A case sits at awaiting_seller while its clock runs, and the sweep escalates the
 * ones that reach the end of it. The seller answering is the case leaving that
 * state, so the answer moves it to open - the status the sweep never decides and
 * an admin does - and records why on the case itself.
 *
 * The condition is the field it sets, the same way every other claim in this file
 * works: a case decided in the meantime is not moved back to open, and a second
 * answer from the same seller finds nothing at awaiting_seller and writes nothing.
 *
 * The case is found by the order, not by the request. A buyer can ask twice - only
 * an open or awaiting_seller case refuses a second ask (createHelpRequest) - and the
 * case hangs off the newest ask, so matching on helpRequestId left the case at
 * awaiting_seller when the seller answered the older ask. The answer landed, the
 * case did not move, and the buyer's page went on saying the seller had written and
 * not decided. The case belongs to the order's conversation rather than to one
 * request, and linking it to the newest request was only ever a convenience.
 */
const handCaseBackAfterAnswer = async (
  tx: Prisma.TransactionClient,
  input: { orderId: string; shopId: string; sellerId: string; answer: string; now: Date },
) => {
  // One bounded read, in the transaction this decision is made in: both id columns matched in
  // both types they can hold, this shop, `awaiting_seller`, no decision stamp, and at most two
  // candidates. `tx` rather than the module client, because a read outside the snapshot the
  // write lands in answers something plausible that no test here would catch.
  const waiting = await readWaitingCaseIds(tx, input.orderId, input.shopId);
  // At most one case on an order is open or awaiting_seller, which is what makes a
  // second ask impossible while one is. More than one here is a broken invariant,
  // and taking the first would hand an admin a case the seller may not have
  // answered: this fails closed and leaves the case where it is instead. A reply that
  // is not a list is a failed read rather than an empty one, and the reader throws on
  // it, so an unreadable read cannot arrive here as "no case waiting" either.
  if (waiting.length !== 1) return;
  const openCaseId = waiting[0];
  const moved = await tx.order_cases.updateMany({
    where: { id: openCaseId, status: "awaiting_seller", AND: [unset("decidedAt")] },
    // sellerAnsweredAt is what the sweep's second pass reads: open is a status its
    // due-seller pass never looks at, so an answered case has to be findable by
    // something, or it waits for an admin who was never told.
    //
    // The answer also clears the escalation stamp, because it starts a new round.
    // A case whose clock ran out was handed to an admin, and the seller answering
    // afterwards is the case coming back: without this the answer would inherit
    // the old round's stamp and reach nobody - the direct hand-off below and the
    // sweep's second pass both test that the stamp is unset.
    data: { status: "open", sellerAnsweredAt: input.now, escalatedAt: null, escalatedReason: null },
  });
  if (moved.count !== 1) return;
  await tx.case_events.create({
    data: {
      caseId: openCaseId,
      at: input.now,
      actorType: "seller",
      actorId: input.sellerId,
      kind: "seller_answered",
      fromStatus: "awaiting_seller",
      toStatus: "open",
      reasonCode: "seller_answered",
      note: `the seller answered "${input.answer}" on the request; the case waits for an admin`,
    },
  });
};

/**
 * The seller accepts or declines a help request.
 *
 * The answer is a line in the pair's own conversation (see
 * utils/help-request-answer), and the stamp is the claim: updateMany with the
 * two conditions that made the row eligible, so two clicks - or a double submit -
 * write one line, not two. The claim, the line and the notice are one
 * transaction, so a stamp never exists without the line it stands for.
 * Declining is an answer too, and it stamps the same field: silence is not an
 * answer, and a request the seller never answered must stay distinguishable
 * from one they refused.
 */
export const answerHelpRequest = async (req: any, res: Response, next: NextFunction) => {
  try {
    const sellerId = req.seller?.id;
    const answer = req.body?.answer;
    if (!isHelpAnswer(answer)) {
      return sendApiError(res, 400, "Answer with accept or decline.");
    }

    const shop = await prisma.shops.findUnique({ where: { sellerId } });
    if (!shop) return sendApiError(res, 404, MONEY_REFUSALS.noShopOnHelpAnswer);

    const helpRequest = await prisma.help_requests.findUnique({
      where: { id: String(req.params.id) },
    });
    // Someone else's request answers as missing, not as forbidden: the id is not
    // a secret, but a seller has no reason to learn which ids are real.
    if (!helpRequest || helpRequest.shopId !== shop.id) {
      return sendApiError(res, 404, "Help request not found.");
    }
    // Whether this answer is refused, read from the order rather than from the
    // request. A buyer can ask twice and the case hangs off the newest ask, so the
    // request's own case is not the order's case: refusing on a decided request
    // while the order has a case waiting left the buyer with a case nobody could
    // move, since the answer is what moves it.
    //
    // The rule is one sentence: an answer is refused only when the order has no case
    // waiting for one. A waiting case means the answer is allowed whatever request it
    // arrives on, and handCaseBackAfterAnswer takes that case. More than one waiting
    // is the broken invariant both reads fail closed on - createHelpRequest refuses a
    // second ask while one is open, so an order should never have two.
    // One bounded read that answers the question the gate asks: both id columns in both types
    // they can hold, this shop, `awaiting_seller`, no decision stamp, and at most two candidates.
    // A typed filter cannot see a row holding a plain string, so this gate read nothing waiting
    // for such a case, took the branch below, and recorded an answer on the case that was
    // waiting for exactly that answer. A reply that is not a list throws instead of counting
    // zero, so an unreadable read cannot pass as "nothing waiting" either.
    const waitingCount = (await readWaitingCaseIds(prisma, String(helpRequest.orderId), String(shop.id)))
      .length;
    if (waitingCount > 1) {
      // Nothing is written: an answer that moved one of two waiting cases would hand
      // an admin a case the seller may not have answered. The sentence is the only
      // one that is true here, and this state is one the system does not produce.
      return sendApiError(
        res,
        409,
        "This order has more than one case waiting for the seller, so this answer cannot be recorded.",
      );
    }
    if (waitingCount === 0) {
      // Nothing waiting, so the refusal is the one this route already gave: a decided
      // case has nothing left to answer, and an answer on one would record, tell the
      // buyer the seller answered, and move nothing.
      const caseOnRequest = await prisma.order_cases.findFirst({
        where: { helpRequestId: helpRequest.id },
        orderBy: { openedAt: "desc" },
      });
      if (caseOnRequest && (caseOnRequest.status === "decided" || caseOnRequest.status === "closed")) {
        return sendApiError(res, 409, "This case has already been decided, so there is nothing left to answer here.");
      }
    }

    const now = new Date();

    // The conversation is found or made first, outside the transaction: the
    // lookup creates one when the pair has none, an empty conversation left by a
    // failed answer is harmless, and it is a second document to lock otherwise.
    const { conversation } = await findOrCreatePairConversation(prisma, {
      userId: helpRequest.userId,
      sellerId: String(sellerId),
    });
    // The order's number, read here because both the chat line and the notice below name the
    // order, and this is the sentence a buyer may paste back into search: the hex fragment it
    // used to carry matches nothing there (order-number.ts:35 takes "ORD-1042", "ord1042" or
    // "1042"). One column on one read, before the transaction that writes the answer.
    const answeredOrder = await prisma.orders.findUnique({
      where: { id: helpRequest.orderId },
      select: { orderNumber: true },
    });
    const answeredOrderNumber = answeredOrder?.orderNumber ?? null;

    // The claim, the line and the notice are one write. The claim used to be a
    // write of its own, and the release below it existed to undo a stamp that
    // had landed without the line - releasing it, retrying the release, and
    // logging when the release failed and left a request nobody could answer.
    // A stamp written in this transaction has no such state: a crash before the
    // commit leaves the request untouched and answerable, and a crash after it
    // leaves all three written, so a retry loses the claim and is refused.
    //
    // What makes one answer win is the claim's where clause - an updateMany
    // whose condition is the field it sets. Two attempts in overlapping
    // transactions cannot both match it, because the second is writing the
    // document the first one holds, and Mongo aborts it as a write conflict.
    // That is the same loss as a count of 0 and is answered the same way.
    let written: { conversationId: string; messageId: string } | null = null;
    let writeError: any = null;
    try {
      written = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const claim = await tx.help_requests.updateMany({
          where: {
            id: helpRequest.id,
            // The case flag is not a condition here. A case on the request is
            // what waits for this answer, so excluding it made the one person who
            // could end the wait the one person who could not answer.
            AND: [unset("sellerFirstReplyAt")],
          },
          data: { sellerFirstReplyAt: now },
        });
        if (claim.count === 0) return null;
        const answered = await recordHelpAnswer(tx, {
          orderNumber: answeredOrderNumber,
          helpRequest: {
            id: helpRequest.id,
            orderId: helpRequest.orderId,
            userId: helpRequest.userId,
            type: helpRequest.type,
          },
          sellerId: String(sellerId),
          answer,
          now,
          conversation,
        });
        // The answer is the thing the case was waiting for, so the case leaves
        // awaiting_seller in the same transaction. A case still sitting there
        // would be escalated for a seller who answered, and the escalation is for
        // one who did not.
        await handCaseBackAfterAnswer(tx, {
          orderId: helpRequest.orderId,
          shopId: shop.id,
          sellerId: String(sellerId),
          answer,
          now,
        });
        return answered;
      });
    } catch (error: any) {
      // A write conflict is a lost claim, not a failure. Everything else is a
      // real failure and belongs to the error middleware.
      if (!isWriteConflict(error)) throw error;
      writeError = error;
    }

    if (!written) {
      // The sentence is chosen from what the request records, not from the error.
      // Two reasons, and both were a wrong sentence before:
      //
      // A write conflict aborts the loser before the winner commits, so the first
      // read after one can still show the request unclaimed. And the label Mongo
      // puts on a retryable failure inside a transaction is on a step-down, an
      // interrupted operation and a dropped connection too - each of which wrote
      // nothing at all. Telling a seller "already answered" about a request they
      // never answered reads as the product being broken, so nothing is refused
      // on the strength of the error alone.
      const after = await readAnswerState(prisma, helpRequest.id);
      // Deleted between the read above and the claim: the request is gone, and
      // that is the same answer the pre-read would have given.
      if (!after) return sendApiError(res, 404, "Help request not found.");
      if (after.sellerFirstReplyAt) {
        return sendApiError(res, 409, "This request was already answered.");
      }
      // Nothing is recorded, so nothing was written by anyone: this was not a
      // lost claim. The failure stays a failure, and the seller's retry gets the
      // truthful answer from whatever the request records by then.
      throw (
        writeError ??
        new Error(
          `Help request ${helpRequest.id} on order ${helpRequest.orderId}: the answer was neither written nor refused, and the request records no answer.`,
        )
      );
    }

    logger.info(
      `Help request ${helpRequest.id} on order ${helpRequest.orderId}: seller ${sellerId} answered "${answer}".`,
    );

    // The line is committed, so the buyer is told after the commit rather than
    // during it: a publish that fails must never roll back an answer the seller
    // gave. Best effort - the row is stored either way (row 493).
    await announceHelpAnswer({
      userId: helpRequest.userId,
      conversationId: written.conversationId,
      messageId: written.messageId,
      content: helpAnswerLine({
        orderId: helpRequest.orderId,
        orderNumber: answeredOrderNumber,
        type: helpRequest.type,
        answer,
      }),
      createdAt: now,
    });

    // The case left awaiting_seller, so somebody has to be told it needs them.
    // After the commit, deliberately: a notice that cannot be written must not
    // roll back an answer the seller gave. The lease makes the retry safe, and the
    // sweep's second pass is what picks it up if this fails.
    //
    // The read below asks for a case whose escalation stamp is unset, and the
    // answer's own write is what guarantees that: it cleared the stamp the round
    // that just ended had left behind.
    try {
      const answeredCase = await prisma.order_cases.findFirst({
        where: { helpRequestId: helpRequest.id, status: "open", AND: [unset("escalatedAt")] },
      });
      if (answeredCase) {
        const escalation = await escalateCaseToAdmin({
          db: prisma,
          orderCase: answeredCase,
          now,
          runId: `seller-answer ${helpRequest.id}`,
          kind: "seller_answered",
        });
        if (!escalation.ok) {
          logger.warning(
            `Help request ${helpRequest.id}: the seller answered and the case could not be handed to an admin (${escalation.reason}). ${refusalFollowUp(escalation.reason)}`,
          );
        }
      }
    } catch (error: any) {
      logger.error(
        `Help request ${helpRequest.id}: the seller answered and telling an admin threw: ${error?.message || error}`,
      );
    }

    return res.status(200).json({
      answered: answer,
      conversationId: written.conversationId,
      messageId: written.messageId,
    });
  } catch (error: any) {
    return next(error);
  }
};

/** The reasons a photo is required for: the ones where the photo is the evidence. */
const PHOTO_REQUIRED_TYPES: readonly string[] = ["damaged", "not_as_described"];

/** At most this many photos per case: a case needs evidence, not an album. */
const CASE_PHOTOS_MAX = 5;

/**
 * Remove stored photos that no case will refer to, and record the ones that would not go.
 *
 * Best effort by design: the refusal (or the failure) is what the buyer needs, so a delete
 * that fails is logged rather than turned into a 500. What it leaves behind is a private
 * object with no row pointing at it. Unreachable is not gone: the object is private with
 * no expiry, so it sits in the provider until something removes it. What removes it is
 * `apps/order-service/src/utils/case-photo-sweep-run.ts`, which collects the objects in
 * /case_photos that no case
 * row references and, separately, deletes the photos of a case decided or closed past
 * CASE_PHOTO_RETENTION_DAYS. This log line is what a person reads to know one is out there.
 */
const discardStoredPhotos = async (photos: StoredCasePhoto[], context: string) => {
  for (const photo of photos) {
    try {
      const removed = await deleteCasePhoto(photo.fileId);
      if (!removed) {
        logger.error(`Case photo ${photo.fileId}${context}: the file could not be removed.`);
      }
    } catch (error: any) {
      logger.error(`Case photo ${photo.fileId}${context}: removing the file threw: ${error?.message ?? error}`);
    }
  }
};

/**
 * The photos for a case the buyer is about to open, uploaded before the case exists.
 *
 * Stored before the case exists, because a case cannot be created with a photo it does not
 * have yet. The file is private and its plain URL answers 401; nothing can read it until a
 * case row refers to it, because the read path signs only paths a case carries.
 *
 * Which means every path that ends without a case has to give the files back: not only an
 * insert that failed, but every refusal between the upload and the insert - a request with
 * no reason, a note under the minimum, a case that may not open on this order - and a
 * failure partway through this route's own loop. The open route deletes them on all of
 * those, this route deletes what it stored when its loop throws, and a delete that itself
 * fails leaves an object nothing refers to: unreachable through this app, and logged.
 */
export const uploadCasePhotoHandler = async (req: Request, res: Response, next: NextFunction) => {
  // Every photo in one request, stored under one call. The buyer's page sends a batch, so
  // a failure halfway through a batch is this route's to clean up: without it the files it
  // already stored sit there with no case row, no refusal sentence and nothing that ever
  // removes them. The page used to send one file per request, which put that exit in the
  // browser where nothing could undo it.
  const stored: StoredCasePhoto[] = [];
  try {
    const { files } = req.body ?? {};
    const incoming: any[] = Array.isArray(files) ? files : [];
    if (incoming.length === 0) {
      return sendApiError(res, 400, "That file is not an image. A case photo has to be a picture of what went wrong.");
    }
    if (incoming.length > CASE_PHOTOS_MAX) {
      return sendApiError(res, 400, `A case can carry up to ${CASE_PHOTOS_MAX} photos. Remove the extras and try again.`);
    }
    // Every payload is checked before anything is stored, so a bad file in the batch
    // cannot leave the good ones behind it.
    for (const item of incoming) {
      const file = item?.file;
      if (!file || typeof file !== "string" || !isValidImageBase64(file)) {
        return sendApiError(res, 400, "That file is not an image. A case photo has to be a picture of what went wrong.");
      }
    }
    for (const item of incoming) {
      stored.push(await uploadCasePhoto(item.file, String(item?.fileName ?? "")));
    }
    return res.status(201).json({ photos: stored });
  } catch (error: any) {
    await discardStoredPhotos(stored, " uploaded for a case that was never opened");
    return next(error);
  }
};

export const openCase = async (req: Request, res: Response, next: NextFunction) => {
  // The photos this request uploaded, and whether a case came to hold them. Declared
  // outside the try because the catch below has to hand them back too: a failure this
  // route did not name still created no case.
  let uploadedPhotos: StoredCasePhoto[] = [];
  let photosKept = false;
  // The photos are in the store before a case row refers to them, so every path out of
  // this route that is not a created case has to give them back. That is the whole class,
  // not only a failed insert: a buyer who uploads a photo and then fails the note check
  // used to leave a private image of their damaged goods behind with no row, no reader and
  // nothing that ever deletes it.
  //
  // Best effort by design. The refusal is what the buyer needs, so a delete that fails is
  // recorded rather than turned into a 500, and the object it leaves is unreachable
  // through this app because the read path signs only paths a case carries.
  const discardUploadedPhotos = async () => {
    if (photosKept || uploadedPhotos.length === 0) return;
    const orderRef = String((req as any).body?.orderId ?? "");
    await discardStoredPhotos(uploadedPhotos, ` on order ${orderRef} after no case was opened`);
  };
  /** Refuse, and give back the photos this request uploaded. */
  const refuse = async (status: number, message: string) => {
    await discardUploadedPhotos();
    return sendApiError(res, status, message);
  };
  try {
    const userId = String((req as any).user?.id);
    const { orderId, photos } = req.body ?? {};
    // The photos the buyer uploaded for this case (POST /order/api/cases/photos). Only
    // paths this app wrote are accepted, so a row cannot be made to point at somebody
    // else's file, and the count is bounded so a case cannot arrive carrying an album.
    const photoList: StoredCasePhoto[] = Array.isArray(photos)
      ? photos
          .filter((p: any) => isStoredCasePhotoPath(p && p.path) && typeof (p && p.fileId) === "string" && p.fileId)
          .map((p: any) => ({ fileId: String(p.fileId), path: String(p.path) }))
      : [];
    uploadedPhotos = photoList;
    // Checked after the photos are in hand, not before: a request that carries photos but
    // no order still uploaded them, and a check that returns above the assignment leaves
    // refuse() with an empty list to give back.
    if (!orderId) return refuse(400, "An order is required.");
    if (photoList.length > CASE_PHOTOS_MAX) {
      return refuse(400, `A case can carry up to ${CASE_PHOTOS_MAX} photos. Remove the extras and try again.`);
    }
    const order = await ownedOrder(String(orderId), userId);
    if (!order) return refuse(404, "Order not found.");

    const helpRequest = await prisma.help_requests.findFirst({
      where: { orderId: order.id },
      orderBy: { createdAt: "desc" },
    });
    // The reason and the note are chosen when the buyer messages the seller
    // (createHelpRequest validates both), and the case copies the reason off the
    // request. That makes this route the belt-and-braces rather than the first
    // prompt: a case must not open on a request that carries no reason, or a note too
    // thin to say what went wrong - an older row written under the five-character bar,
    // or an API call that skipped the ask route entirely. It refuses and names which
    // one is missing, rather than copying silence onto a case an admin then has to
    // decide.
    if (helpRequest) {
      if (!(CASE_TYPES as readonly string[]).includes(String(helpRequest.type ?? ""))) {
        return refuse(
          409,
          "This request has no reason on it, so a case cannot open from it. Use the contact page and tell us what went wrong.",
        );
      }
      if (String(helpRequest.message ?? "").trim().length < CASE_NOTE_MIN_CHARS) {
        return refuse(409, CASE_NOTE_TOO_SHORT_TO_OPEN);
      }
      // The photo rule, in the route rather than only in the form, so the API cannot be
      // called around it. It keys on the reason, and the reason is the one the request
      // carries - the same value the case will be created with. A photo is required for
      // the reasons where it IS the evidence (something is damaged, something is not what
      // was described) and not for the two where it is not: a parcel that never arrived
      // has nothing to photograph, its evidence is the tracking, and "other" is unbounded,
      // so requiring a photo there would be a rule nobody can satisfy consistently.
      if (PHOTO_REQUIRED_TYPES.includes(String(helpRequest.type ?? "")) && photoList.length === 0) {
        return refuse(
          400,
          "Add at least one photo of the item: for damage or an item that is not as described, the photo is what an admin decides on. Nothing was opened.",
        );
      }
    }
    // The order, not the request: a second request on the same order has no flag
    // on it, so reading only the request let a second case open on an order that
    // already had one.
    const typedOpenCase = await prisma.order_cases.findFirst({
      where: { orderId: order.id, status: { in: ["open", "awaiting_seller"] } },
    });
    const { openCase, decidedCase } = await orderCaseReads(order.id, typedOpenCase);
    const returnWindowDays = await orderReturnWindowDays(order.id);
    const eligibility = caseEligibility({
      order,
      helpRequest,
      openCase,
      decidedCase,
      returnWindowDays,
      now: new Date(),
    });
    if (!eligibility.allowed) {
      const messages: Record<string, string> = CASE_OPEN_REFUSALS;
      // The two refund refusals are not repeated here: their sentences live in
      // case-rules beside the reason that produces them, and a second copy is how a
      // disputed order kept reading as a refunded one (row 1104).
      return refuse(
        409,
        messages[eligibility.reason as string] ||
          buyerReasonSentence(eligibility.reason) ||
          "A case cannot be opened for this order.",
      );
    }

    const now = new Date();
    const openOnce = () =>
      prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        // The flag is the claim on the request, and it is taken before anything
        // is created: the condition is the field it sets, so two opens cannot
        // both match it and the loser leaves no case row and no freeze behind.
        // The condition is caseOpenedAt alone - a seller who already answered
        // does not stop the buyer opening a case, and that stays true.
        //
        // The request is read above and claimed here, so a flag set in between
        // is what this refuses; the read is what makes the sentences friendly,
        // not what makes the claim safe.
        const claim = await tx.help_requests.updateMany({
          where: { id: helpRequest!.id, AND: [unset("caseOpenedAt")] },
          data: { caseOpenedAt: now },
        });
        if (claim.count === 0) throw new CaseAlreadyClaimed();

        // The order is the thing that can have only one open case, and the request
        // flag does not cover it: helpRequestId is unique per case, so a buyer with
        // two asks has two requests, and nothing but the order ties them together.
        // Two opens that both read "no open case" would each create one - and two
        // cases on one order is two decisions and two refunds.
        //
        // The order's frozen mark is the claim. One transaction can take it from
        // unset, and the freeze written below is the same field, so a case cannot
        // exist without it and it cannot be taken twice. The loser leaves nothing
        // behind: the request claim above rolls back with this transaction.
        const orderClaim = await tx.orders.updateMany({
          // The freeze mark, and the two marks the eligibility read refused, asked
          // again here (row 1470): a cancellation that claimed the order between that
          // read and this write leaves a case opening on a cancelled, refunded order.
          where: { id: order.id, AND: [unset("fundsFrozenAt"), ...orderOpenForACaseArms()] },
          data: { fundsFrozenAt: now },
        });
        if (orderClaim.count === 0) throw new CaseAlreadyClaimed();

        const orderCase = await tx.order_cases.create({
          data: {
            orderId: order.id,
            helpRequestId: helpRequest!.id,
            userId,
            shopId: order.shopId,
            type: helpRequest!.type,
            photos: photoList.length > 0 ? photoList : null,
            // The seller's 48 hours start when the case opens, not when an admin
            // gets to it: a case nobody touches is still decided for the buyer,
            // so it cannot sit open waiting for staff. An admin asking again
            // resets the clock.
            status: "awaiting_seller",
            // The admin who follows it, picked at open. A case is never opened
            // without an owner unless there is no admin account at all, which
            // pickCaseOwner logs.
            ownerAdminId: await pickCaseOwner(tx),
            adminRequestAt: now,
            adminRequestDueAt: adminRequestDueAt(now),
            openedAt: now,
            unlockReason:
              order.estimatedDeliveryAt && helpRequest!.type === "not_received"
                ? "estimated_delivery_passed"
                : "seller_window_elapsed",
          },
        });
        await tx.case_events.create({
          data: {
            caseId: orderCase.id,
            at: now,
            actorType: "buyer",
            actorId: userId,
            kind: "opened",
            fromStatus: null,
            toStatus: "awaiting_seller",
            reasonCode: orderCase.unlockReason,
          },
        });
        // The freeze is written by its one writer, inside this transaction, so an
        // open case can never exist without its order marked.
        await setFundsFrozen({ orderId: order.id, caseId: orderCase.id, frozen: true, now, tx });
        return orderCase;
      });

    // One answer for the two doors that can meet a case somebody else opened, so the same fact
    // is not answered two ways. The discriminator is the ask: `order_cases.helpRequestId` is
    // unique (schema.prisma:1256) and the buyer's request is resolved before the transaction, so
    // a case carrying THIS request's id means this request landed - a double click, a retry, or
    // this attempt losing a race to its own twin - and a case carrying another request's id means
    // a different ask met an open case. Handing that buyer the existing case would tell them their
    // case was filed when it was not, which is the failure the 409 protects against.
    //
    // Answers true when it has written the response, false when neither case is visible yet, and
    // the caller answers that for itself.
    const answerWithTheOpenCase = async (): Promise<boolean> => {
      const mine = await prisma.order_cases.findFirst({ where: { helpRequestId: helpRequest!.id } });
      if (mine) {
        // This request landed. The photos this attempt uploaded duplicate the ones the winning
        // attempt attached, so they are given back rather than attached twice.
        await discardUploadedPhotos();
        res.status(200).json({ case: withoutCloseReason(mine) });
        return true;
      }
      // The same both-types fallback as the gate above: this arm decides whether a buyer is
      // told their order already has a case open, and a typed filter here would miss exactly
      // the rows that can hold a second case.
      const openOnOrder =
        (await prisma.order_cases.findFirst({
          where: { orderId: order.id, status: { in: ["open", "awaiting_seller"] } },
          orderBy: { openedAt: "asc" },
        })) ??
        ((await findOrderCasesWithStatus(order.id, ["open", "awaiting_seller"])).sort(byOpenedAtAsc)[0] ?? null);
      if (openOnOrder) {
        // A different ask met an open case. The sentence names it and says plainly what happened
        // to this request's uploads, because they were discarded rather than attached to it.
        await discardUploadedPhotos();
        const openedAt = openOnOrder.openedAt ? new Date(openOnOrder.openedAt) : null;
        const openedOn =
          openedAt && !Number.isNaN(openedAt.getTime()) ? formatDay(openedAt) : "";
        sendApiError(
          res,
          409,
          `This order already has a case open${openedOn ? `, opened on ${openedOn}` : ""}, and the photos you just uploaded were not attached to it. Add them to that case instead.`,
        );
        return true;
      }
      return false;
    };

    let created: any;
    try {
      try {
        created = await openOnce();
      } catch (conflict: any) {
        // The seller's answer and this open both write this request, and Mongo
        // aborts one of the two as a write conflict. One retry settles it: the
        // answer wrote a different field, so the claim is free to take and the
        // case opens, which is the order the buyer's own sequence would give.
        if (!isWriteConflict(conflict)) throw conflict;
        created = await openOnce();
      }
    } catch (error: any) {
      if (error instanceof CaseAlreadyClaimed) {
        // The claim matched nothing: either this request was claimed before (this request landed)
        // or the order's mark was taken (a different ask has a case open). The helper reads which
        // one from the rows rather than guessing, and answers 200 or the naming 409.
        if (await answerWithTheOpenCase()) return;
        // Claimed with no case visible: the winner is mid-flight and this attempt filed nothing.
        return refuse(
          409,
          "This request is already being opened, so nothing was filed twice. If no case appears on the order, send it again.",
        );
      }
      if (isWriteConflict(error)) {
        // Conflicted twice, so the document is being written right now by someone
        // else - and the loser has to wait for that someone to commit before it can
        // say who won. A conflict aborts the loser *before* the winner commits, so a
        // single read here can still show the request unclaimed while the winner's
        // case is about to exist, and that read turned a refusal into a 500 for the
        // losing request. readAnswerState is the same wait the seller's answer uses
        // on the same document, for the same reason: three reads a few milliseconds
        // apart, and a read that finds nothing is what makes a failure safe to report.
        // The wait first, then the rows. Whether this request landed or a different ask took the
        // order, the case row's helpRequestId says which, and the two answers differ - so it is
        // read rather than assumed from the flag alone.
        await readAnswerState(prisma, helpRequest!.id);
        if (await answerWithTheOpenCase()) return;
        // Nothing is visible yet: the winner rolled back, or it has not committed. One more
        // attempt is sound rather than lucky, and the claim is what decides it. The claim is an
        // atomic `unset("caseOpenedAt")` predicate on this request (cases.ts:926), so a winner
        // that committed makes it match nothing and a winner still in flight makes this attempt's
        // write conflict; and `order_cases.helpRequestId` is unique (schema.prisma:1256), so no
        // interleaving can leave two case rows for one ask.
        try {
          created = await openOnce();
        } catch (retryError: any) {
          if (retryError instanceof CaseAlreadyClaimed || isWriteConflict(retryError)) {
            if (await answerWithTheOpenCase()) return;
            // Neither a case nor a claim is visible, so the only thing known is that this
            // request filed nothing. Said without a word about the photos, because on this
            // branch nobody can say whether the other attempt attached them or rolled back.
            return refuse(409, MONEY_REFUSALS.problemReportRacedAnotherChange);
          }
          throw retryError;
        }
        // The extra attempt opened it, so this request is the one that filed the case: its
        // photos are its evidence and the answer is the ordinary 201. Returning here rather
        // than falling through is not a style choice - the fall-through would reach the
        // `throw error` at the end of this catch and hand the buyer the conflict it just
        // recovered from.
        photosKept = true;
        return res.status(201).json({ case: withoutCloseReason(created) });
      }
      // Two unique constraints can refuse this create, and they are not the same
      // answer. helpRequestId is unique per ask, so a second open for the same ask is
      // a refusal with no case to hand back. The order's one-open-case index
      // (order_cases_one_open_per_order, scripts/create-open-case-index.mjs) is the
      // claim this code cannot make on its own: two opens that both read "no open
      // case" can both reach the create, and the index refuses the second. That
      // refusal is not a failure for the buyer - the case that won is open on their
      // order and is theirs - so it answers with that case, in the shape a first open
      // gets, rather than an error over a case they already have.
      if (String(error?.code) === "P2002") {
        // The same two answers as the conflict arm, from the same read: the index refusing this
        // create is a fact about which ask already has a case, not about who won a race, and the
        // helper tells the buyer's own retry (200 with that case) from a different ask meeting an
        // open one (409 naming it, with this request's uploads given back rather than attached).
        if (await answerWithTheOpenCase()) return;
        await discardUploadedPhotos();
        return sendApiError(res, 409, "This order already has a case open.");
      }
      // The freeze inside this transaction claims the order's mark, so this path
      // can meet the same held-order refusal the reopen does. Unreachable in
      // practice - the claim requires the mark unset and this transaction holds
      // the document - but the decide path pins an interleaving on the same
      // reasoning, and a 500 here would tell the buyer nothing at all.
      if (error?.code === "CASE_ORDER_HELD") {
        // Same three arms as the reopen: the sentence says which one, so a buyer is not
        // told a case is open on an order that was cancelled or has a refund queued.
        return refuse(409, error.message);
      }
      throw error;
    }
    // The case exists, so its photos are its evidence from here on and nothing below
    // may hand them back.
    photosKept = true;
    return res.status(201).json({ case: withoutCloseReason(created) });
  } catch (error: any) {
    // A failure this route did not name created no case either, so the photos go back
    // with it. The flag above is what keeps a case that WAS created from losing its
    // evidence to a later throw in the same request.
    await discardUploadedPhotos();
    return next(error);
  }
};

/** The admin queue: oldest deadline first, because that is the one about to be missed. */
/**
 * Answer a case read the database could not convert, or hand the error on.
 *
 * A conversion failure is the one class of read failure an operator can act on, and the shared
 * middleware's sentence cannot say which field or what value because it does not know what was
 * being read. Here the caller does, and on a single-case read so does the id.
 *
 * Everything that is not a conversion failure still goes to next(error): the middleware's other
 * arms - the wallet's code, a bad body, a missing row - are not this case's to answer, and
 * answering them here would put a second vocabulary on failures that already have one.
 *
 * The raw error goes to the log with the case id, which is what pairs the sentence the operator
 * reads with the developer text that says where it came from. It never goes in the response.
 */
const answerUnreadableCase = (
  res: Response,
  next: NextFunction,
  error: any,
  input: { caseId?: string | null; audience?: "admin" | "reader" } = {},
): Response | void => {
  // Both codes are the predicate's business now, and it names them for the whole tree: a local
  // clause here said the shared predicate did not, which stopped being true when it was widened.
  if (!isConversionFailure(error)) return next(error);
  // The same boundary the page reader applies: a failure that names no column is about the read,
  // not about a value in a document, and the sentence below would name a field that does not
  // exist. It answers as a failed read, which is what the four sites in #2540 do.
  if (conversionFieldOf(error) === "unknown") return next(error);
  const field = conversionFieldOf(error);
  const stored = conversionValueOf(error);
  logger.error(
    `[cases] case ${input.caseId ?? "(page)"} could not be converted on the field "${field}" ` +
      `(stored ${stored === null ? "unknown" : JSON.stringify(stored)}): ${error?.message ?? error}`,
  );
  // The audience travels with the sentence, not with the route's own idea of who is reading: the
  // unreadable-cases panel exists only on the admin dashboard, and `GET /cases/:orderId` is
  // authenticated rather than admin-only, so a buyer or a seller must not be sent to it.
  return sendApiError(
    res,
    409,
    caseUnreadableMessage({
      field,
      stored,
      caseId: input.caseId ?? null,
      audience: input.audience ?? "reader",
    }),
    {
      code: "RECORD_UNREADABLE",
      field,
    },
  );
};

/**
 * The documents a queue page could not convert, in the words the operator's other surfaces use.
 *
 * The raw error goes to the log with the document's id, exactly as `answerUnreadableCase` does, and
 * never into the response: the sentence a person reads names the field, the value stored in it and
 * what clears it, and it is the same sentence the single-case read answers with, so the two routes
 * cannot drift into two vocabularies for one failure.
 */
const unreadableCasesOnPage = (documents: UnreadableCaseDocument[]) =>
  documents.map((document) => {
    const stored = conversionValueOf({ message: document.error });
    logger.error(
      `[cases] the queue's page could not convert case ${document.id} on the field "${document.field}" ` +
        `(stored ${stored === null ? "unknown" : JSON.stringify(stored)}): ${document.error}`,
    );
    return {
      id: document.id,
      message: caseUnreadableMessage({ field: document.field, stored, caseId: document.id, audience: "admin" }),
    };
  });

export const listCases = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = String(req.query.status ?? "open,awaiting_seller");
    const asked = Math.max(1, Number(req.query.page ?? 1));
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20)));
    const where = { status: { in: status.split(",").map((s) => s.trim()).filter(Boolean) } };
    // The count first, because the page cannot be cut without it. `readCasePage` takes no skip - its
    // page is the head of the ordering - so a page past the first is read as the prefix up to it and
    // sliced, and this clamp is what keeps that prefix inside the collection: a page number past the
    // end must not ask the database for a page the size of the page number.
    const total = await prisma.order_cases.count({ where });
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(asked, totalPages);
    const offset = (page - 1) * limit;
    // The queue reads through the page reader the sweep reads through, not a bare findMany: one
    // document the database cannot convert used to cost this route the whole page, and the route
    // answered 409 to every admin about a row none of them had asked for. The reader hands back the
    // rows it could read and names the documents it could not, so the queue keeps working for the
    // cases it can read and the ones it cannot are reported beside them instead of taking the page
    // down with them.
    const read = await readCasePage(prisma, {
      where,
      orderBy: [{ adminRequestDueAt: "asc" }, { openedAt: "asc" }],
      take: offset + limit,
    });
    const cases = read.rows.slice(offset);
    const unreadable = unreadableCasesOnPage(read.unreadable);
    // The queue's one question about the money: is this case's order frozen, and does
    // another case hold it. Two open cases on one order are possible where the
    // one-open-per-order index is missing (a hand-run deploy step), and the second case
    // can never take the mark - the sweep leaves it off its page so it stops retrying,
    // and without these two fields nothing would ever say why. One read for the page,
    // not one per case: the queue pages twenty at a time.
    const orderIds = [...new Set(cases.map((row: any) => String(row.orderId)))];
    const orders = orderIds.length
      ? await prisma.orders.findMany({
          where: { id: { in: orderIds } },
          select: { id: true, openCaseId: true, orderNumber: true },
        })
      : [];
    const orderById = new Map((orders ?? []).map((order: any) => [String(order.id), order]));
    const rows = cases.map((row: any) => {
      const order: any = orderById.get(String(row.orderId));
      const mark = order?.openCaseId ? String(order.openCaseId) : null;
      // Only the held fact travels. `fundsFrozen` was on this payload for a day and read
      // by nothing: a case that is open, unheld and unfrozen is the ordinary shape the
      // sweep repairs within the quarter hour, so naming it on every row would be a column
      // of noise, and a field sent for no reader is a field that leaks by default.
      return {
        ...withoutCloseReason(row),
        // Null rather than the row's own id when the mark is this case's: a row cannot
        // read as held by itself.
        heldByAnotherCaseId: mark && mark !== String(row.id) ? mark : null,
        // The number the buyer's page prints, which is what the queue's Order cell names a
        // case by. The screen read `orderNumber` off the row from the day that cut landed
        // and this select never asked the order for it, so every row fell back to six
        // characters of the id and nothing said so: a field the screen reads and the route
        // does not send is a screen that looks finished. Null, not a fragment, when the
        // order predates the numbers - the screen holds that fallback, in one place.
        orderNumber: order?.orderNumber ?? null,
      };
    });
    return res.status(200).json({ cases: rows, unreadable, page, total, totalPages });
  } catch (error: any) {
    // What reaches here is a read the page reader could not narrow: a failure that is not a
    // conversion, or one whose page named no document. It is answered as a failed read, never as an
    // empty queue - a database that is down and a document that will not convert are different
    // facts, and a screen that showed them the same way would report a broken queue as a clean one.
    //
    // Admin-only route (`order.routes.ts`: `isAdmin`), so this reader has the panel.
    return answerUnreadableCase(res, next, error, { audience: "admin" });
  }
};

/** Oldest first, for the arm that names the case already open on an order. */
const byOpenedAtAsc = (a: { openedAt?: Date | string | null }, b: { openedAt?: Date | string | null }) =>
  (a.openedAt ? new Date(a.openedAt).getTime() : 0) - (b.openedAt ? new Date(b.openedAt).getTime() : 0);
/** Newest decision first, for the arm that refuses over a question already answered. */
const byDecidedAtDesc = (a: { decidedAt?: Date | string | null }, b: { decidedAt?: Date | string | null }) =>
  (b.decidedAt ? new Date(b.decidedAt).getTime() : 0) - (a.decidedAt ? new Date(a.decidedAt).getTime() : 0);

/**
 * What a buyer is told when the case they want to add to is closed.
 *
 * Both refusing sentences used to end "message the seller from the order page", and that control
 * cannot be on screen in either state that prints them. The buyer's page renders "Message the
 * seller" only when `canMessageSeller` holds, which requires `!hasSupportLink`, and
 * `hasSupportLink` is true for `view_case` and `view_request` - the two actions an order with a
 * case carries. These sentences are reachable only from an order that has a case, so the payload
 * carries one of those two actions and the control is absent by construction - the sentence
 * pointed at the one thing the screen cannot show.
 *
 * The contact page is the channel that is there: a real route, reachable at every width and from
 * every state, needing no prior relationship with the shop. The inbox was considered and is not
 * this destination: it is reachable, but nothing in the buyer's app starts a conversation, so it
 * only works for a buyer who already has a thread - which these sentences cannot assume.
 */
export const CASE_NOTE_CLOSED =
  "This case is closed, so a note added now would not be read by anyone. Nothing on your side reopens a case; use the contact page and tell us what has changed.";

/**
 * What a buyer is told when the case is live but not taking notes: it is in front of a person.
 *
 * `awaiting_admin` is the state two live rows carry and nothing in the tree writes, and the
 * buyer's own payload shows it as "with our team". A note there would land mid-decision, so the
 * route refuses - but it must not borrow the closed sentence to do it. That sentence says nobody
 * will read the case, and in this state somebody is reading it right now: the buyer would be told
 * their case is finished at the moment it is being decided.
 */
export const CASE_NOTE_WITH_TEAM =
  "This case is with our team right now, and they are reading it as it stands. A note added while they are deciding is not how to add to it; use the contact page and tell us what has changed.";

/**
 * The sentence for the state that refused, never for the fact of a refusal.
 *
 * Two states refuse and they mean opposite things: closed is finished, and a note there is a dead
 * letter; a case with the team is live, and a note there would land in the middle of a decision.
 * One sentence cannot say both without being false on one of them, which is how the closed words
 * came to be printed on a case an admin was reading.
 */
export const caseNoteRefusal = (status: CaseNoteRefusedStatus): string => {
  // Exhaustive over the refusing list, with no default: a status the list does not name cannot
  // reach this function, because `isCaseNoteRefusedStatus` is the only door and it narrows. A
  // status added to the list without a case here fails `tsc` rather than answering with a
  // sentence nobody chose - which is the failure this whole cut exists to make impossible.
  switch (status) {
    case "closed":
      return CASE_NOTE_CLOSED;
    case "awaiting_admin":
      return CASE_NOTE_WITH_TEAM;
  }
};

/**
 * What a buyer is told when the case is in a state this code does not recognise.
 *
 * The alternative was the with-the-team sentence, which claims a person is reading a case nobody
 * has described; and the closed one, which claims it is over. Neither is known here, so this says
 * only what is.
 *
 * It used to end "Reload the page and try again", and that instruction could not change the state
 * that produced it: a reload re-reads a case whose status this build does not recognise and shows
 * the same page, and the note box is not even drawn for such a status (the buyer's case page gates
 * it on the same list the route refuses from, `case/page.tsx:347` and `:580`). So the arm is
 * reached by a page that was opened while the status was an accepting one, or by a client that is
 * not the page.
 *
 * Nothing here notifies the shop or an operator: the route refuses and writes nothing, and there
 * is no monitor over case status values, so a sentence claiming the shop had been told would
 * promise something nothing does. What the buyer genuinely has is the contact page, which is a
 * real page and the channel the shop reads, so the sentence names it and says what to send.
 *
 * Where the way in is depends on the width, and that is why the sentence names the page rather
 * than pointing at a link. At `lg` and up the link is in the top bar on every route
 * (`TopBar.tsx:46`, whose own root is `hidden lg:flex` at `TopBar.tsx:12`). Below `lg` it is in
 * the drawer: the mobile bar's menu button opens `SidebarMobile` (`Header.tsx:73-76`, rendered at
 * `Header.tsx:178`), and the drawer's menu tab carries `/contact` (`SidebarMobile.tsx:48`). So
 * "use the contact page" is true at both widths, and a sentence pointing at a link in one fixed
 * place would be true at one.
 */
export const CASE_NOTE_UNRECOGNISED_STATUS =
  "A note cannot be added to this case right now, and nothing was written. This page cannot act on the case in its current state, so use the contact page and tell us what you wanted to add.";

/**
 * A buyer adding a fact to the case they already have (ruled 18 Dec).
 *
 * The route that opens a case refuses a second one on the same order, and that refusal is
 * right: the refund cap, the reservation count and the ledger attribution all read the case
 * count, so a second case reopens the pooling problems the money code guards against. What
 * was missing was the other half - a buyer who learns something after opening a case had
 * nowhere to put it, and the only remaining path was the seller chat, which is not the case
 * and leaves no record on it.
 *
 * So this appends one entry to the case's own log, with no status write and no money field.
 * The row is the whole record: `case_events` is append-only, and every reader of a case -
 * the operator's panel, the seller's answer screen - already reads that table.
 */
export const addBuyerCaseNote = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = (req as any).user?.id;
    const orderId = String(req.params.orderId);
    if (!/^[0-9a-f]{24}$/i.test(orderId)) {
      return sendApiError(res, 400, "That is not an order id.");
    }
    const text = String(req.body?.message ?? "").trim();
    // The same minimum the case-open route and the form's counter use, from one constant, so
    // a note that is too short to answer is refused here rather than read as a shrug.
    if (text.length < CASE_NOTE_MIN_CHARS) return sendApiError(res, 400, CASE_NOTE_TOO_SHORT);

    const order = await ownedOrder(orderId, String(userId));
    if (!order) return sendApiError(res, 404, "Order not found.");

    // Both types, for the reason the open route carries: six live rows hold a plain string
    // orderId, and a typed read would answer "no case" about a case that exists.
    const caseId = await findOrderCaseId(orderId);
    if (!caseId) return sendApiError(res, 404, "No case is open for this order.");
    const orderCase = await prisma.order_cases.findFirst({ where: { id: caseId } });
    if (!orderCase) return sendApiError(res, 404, "No case is open for this order.");

    const status = String((orderCase as any).status ?? "");
    if (!(CASE_NOTE_ACCEPTING_STATUSES as readonly string[]).includes(status)) {
      // Refused from the list rather than from the complement of the accepting one: a status in
      // neither list is not a refusal this code can describe, and it must not borrow a sentence.
      const refusal = isCaseNoteRefusedStatus(status)
        ? caseNoteRefusal(status)
        : CASE_NOTE_UNRECOGNISED_STATUS;
      return sendApiError(res, 409, refusal);
    }

    await prisma.case_events.create({
      data: {
        caseId,
        actorType: "buyer",
        actorId: String(userId),
        kind: "buyer_note",
        note: text,
      },
    });

    // The log as it now stands, in the shape the case read returns, so the page can show the
    // note it just wrote without a second round trip guessing whether it landed.
    const events = await prisma.case_events.findMany({ where: { caseId }, orderBy: { at: "asc" } });
    return res.status(201).json({ events });
  } catch (error: any) {
    return next(error);
  }
};

/** One case with its log. The buyer sees their own, the seller their shop's, an admin any. */
export const getCase = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // An order id that is not an ObjectId is refused here, before anything is read. The
    // both-types match below hands the id to the driver as `{ $oid }`, which only parses for 24
    // hex characters - anything else is a parse error, and the catch would answer 500 about a
    // request the caller can see is malformed. The route in this file that takes a case id
    // already answers it this way, for the same reason; this is the same check, one parameter
    // over.
    //
    // What this deliberately does not do is turn a failed read into an answer. A valid id that
    // the database cannot answer still throws, and the catch answers a failure: the 404 below is
    // only for a read that answered "no case", which is a different thing from a read that did
    // not answer at all.
    const orderId = String(req.params.orderId);
    if (!/^[0-9a-f]{24}$/i.test(orderId)) {
      return sendApiError(res, 400, "That is not an order id.");
    }
    // isAuthenticated puts a seller on req.seller and leaves req.user to a buyer
    // (or an admin), so reading req.user alone compared a shop's sellerId against
    // "undefined" and refused the shop its own case.
    const user = (req as any).user ?? {};
    const seller = (req as any).seller;
    // The id is matched against both types before the typed read, for the reason
    // readAnyOrderCase gives: the column is @db.ObjectId and six live rows hold a plain
    // string, so a typed filter answers "no case" about a case that exists. The typed read
    // that follows is by `id`, which is an ObjectId in every row.
    const caseId = await findOrderCaseId(orderId);
    if (!caseId) return sendApiError(res, 404, "No case is open for this order.");
    const orderCase = await prisma.order_cases.findFirst({
      where: { id: caseId },
      orderBy: { openedAt: "desc" },
    });
    if (!orderCase) return sendApiError(res, 404, "No case is open for this order.");

    const isAdmin = user.role === "admin";
    const isBuyer = orderCase.userId === String(user.id);
    let isSeller = false;
    if (!isAdmin && !isBuyer) {
      const shop = await prisma.shops.findUnique({ where: { id: orderCase.shopId } });
      isSeller = Boolean(shop && seller?.id && shop.sellerId === String(seller.id));
    }
    if (!isAdmin && !isBuyer && !isSeller) return sendApiError(res, 403, "This case is not on your account.");

    const events = await prisma.case_events.findMany({ where: { caseId: orderCase.id }, orderBy: { at: "asc" } });
    // The provider's reference is a handle on the money, not something the seller
    // can act on, so it is left out of their copy of the case rather than trusted
    // not to be quoted back.
    //
    // The whole row goes out, and `decidedAt` is the column the panel's hand refund is
    // priced from: `caseHandRefundPrice` reads it against the order's last settle stamp to
    // decide whether a row that kept no settled base is provable, so a projection added here
    // that drops it turns a decided case that owes money into one the screen refuses to
    // price. No writer produces that row - the decision writes the status and the stamp in
    // one object, and the reopen clears the stamp with the amount - which is why this is a
    // sentence and a case (tests/unit/case-read-carries-the-decision-time.spec.ts) rather
    // than a fourth answer in the pricer.
    const shown = withoutCloseReason(
      isSeller ? (({ refundReference, ...rest }: any) => rest)(orderCase) : orderCase,
    );
    // The buyer's one request to look at this case again, and the admin's answer to it.
    //
    // Read for the two readers who act on it: the buyer writes it and reads the answer, the admin
    // decides it. The seller's copy stays without it - a request between the buyer and the platform
    // is not the shop's to read, and the seller's copy already leaves the buyer's own words out.
    //
    // The delivery date comes from the order because the window is measured from the later of the
    // decision and the delivery the case was decided against; a read that fails leaves it out, which
    // measures the window from the decision alone - the shorter window, and the one that refuses
    // rather than invites.
    let reopenRequest: ReturnType<typeof reopenRequestView> | null = null;
    if (isBuyer || isAdmin) {
      // The request read is caught, and it is the only read here whose failure is told apart from an
      // empty answer. The case, its decision and its money are this page's job; a request between the
      // buyer and the platform is the newest thing on it, and a store that cannot answer it must not
      // make the case unreadable. But "could not read" is not "there is none": a buyer who already
      // asked would be offered the ask again, and the panel would tell an admin there is nothing
      // waiting. So the failure answers nothing at all and the block is left off the page - the
      // honest shape for a state this read could not establish. The orders read beside it is caught
      // for the same reason and answers null, because a missing delivery date only shortens a window.
      const [requestRead, orderDelivery] = await Promise.all([
        (async () => {
          try {
            const row = await prisma.case_reopen_requests.findFirst({
              where: { caseId: orderCase.id },
              orderBy: { requestedAt: "desc" },
            });
            return { answered: true as const, row };
          } catch {
            return { answered: false as const, row: null };
          }
        })(),
        prisma.orders
          .findUnique({ where: { id: orderCase.orderId }, select: { estimatedDeliveryAt: true } })
          .catch(() => null),
      ]);
      const requestRow = requestRead.row;
      if (requestRead.answered) {
        // The request's photos, signed for this read and this reader, like the case's own. A count
        // tells the admin how much evidence exists and not one thing about it; the module's rule rests
        // on the admin having read what the buyer attached, so the links travel with the answer.
        const requestPhotoUrls = (Array.isArray((requestRow as any)?.photos) ? ((requestRow as any).photos as any[]) : [])
          .map((photo) => signedCasePhotoUrl(photo && photo.path))
          .filter((url): url is string => Boolean(url));
        reopenRequest = reopenRequestView({
          request: requestRow ?? null,
          decidedAt: orderCase.decidedAt,
          deliveryDueAt: orderDelivery?.estimatedDeliveryAt ?? null,
          photoUrls: requestPhotoUrls,
        });
      }
    }
    // The admin's panel is the screen that records a hand payout, so it is the one
    // that has to know a chargeback stands in the way. Without this it reads "pay
    // the buyer, then record it here" and the record is refused after the money has
    // left. The rule is the settle route's own, from one definition.
    let handPayoutBlocked: string | null = null;
    let orderStamp: {
      status: string | null;
      needsReconciliationAt: Date | null;
      reconciliationKind: string | null;
      reconciliationReason: string | null;
    } | null = null;
    // What the provider has already returned on this order, and the figure it stood at
    // when this decision wrote its cap, for the panel that records a hand payout: the
    // amount a person still has to hand over is the decision less what settled since
    // the decision was made, and without these the screen can only repeat the decision
    // (row 1300). Admin only, like the block above: the buyer and the shop read the
    // case, not the order's money.
    //
    // Sent as a resolved number, not as null, and the status goes with it: whether a figure
    // may be named is `caseHandRefundPrice`'s question, and it answers it from the two
    // together. A refunded row with no marker is `unprovable` there, which is the arm that
    // needs a person; a row with any other status prices, with a markerless row pricing as 0
    // settled - so the whole decision is owed, which is true of a row whose refund never
    // completed (a completed refund writes the status in the same statement as the money).
    //
    // A real 0 is a fact about money, not a missing value: the marker is lowered to exactly 0
    // when a provider refund fails and takes the whole settled figure back off it
    // (order-refund-record.ts, lowerSettledMarkerForFailedRefund). It means nothing has
    // settled, and for any status but "refunded" the panel's arithmetic is decision minus
    // settled either way. The one combination where the arithmetic does not run is a
    // "refunded" row with a settled figure of 0: `caseHandRefundPrice` answers `unprovable`
    // there rather than pricing the whole decision as owed, because a row that says the
    // money is back and records none of it back is the shape that needs a person. That
    // refusal is the safe direction, and it is the pricer's rule, not this read's.
    //
    // Three arms reach the default below and all three now read the same way to the pricing
    // function: the column is absent, the reader is not an admin, and the order read failed.
    // The non-admin arm prices nothing it should not see, because the panel is not shown.
    let refundSettledMinor: number | null = null;
    let refundSettledBaseMinor: number | null = null;
    // The figure the order records as committed, `refundedMinor`. It is on this read because the
    // page's header prints it and the panel re-reads after every write: without it here the header
    // could only come from the page's read at load, which a decision never refreshes, so the header
    // kept saying "None recorded on the order" over a panel that had just recorded the refund.
    let orderRefundedMinor: number | null = null;
    // When the money last moved. A row written before the base existed can only be
    // priced from this against the case's decidedAt, so the panel has to be given it:
    // without it the screen cannot tell a legacy row that is fully owed from one whose
    // money moved after the decision (row 1300).
    let refundSettledAt: Date | null = null;
    // The order's own refund status. The panel needs it for one decision: a row it cannot
    // price is closable without a figure only when the order reads "refunded", which is the
    // branch the settle route closes before it prices anything.
    let orderRefundStatus: string | null = null;
    // The figure the order records as still owed, for the admin's clear control. It is the
    // only number on this screen that a person can withdraw, and the screen cannot offer the
    // control without knowing one is there: the route refuses a row that records none, and a
    // button whose only outcome is a refusal is worse than no button.
    let orderRefundOwedMinor: number | null = null;
    // Whether a person paid this by hand, from the row the settle route writes for it: the
    // `cod_settlement` debit it creates in the same transaction that settles the case
    // (case-decision.ts). A positive recorded fact, because the case status cannot carry this one -
    // three writers set `manual_settled` and two of them pay nobody (the lost-chargeback close and
    // the provider-paid close) - and this read strips `refundCloseReason` before it answers, so no
    // screen can tell them apart from the case row (row 2617).
    //
    // `undefined` is a third answer and it is not `false`: the ledger lookup did not answer. The
    // admin's card prints a word for that answer, and the buyer's sentences refuse the payer claim
    // on it rather than guessing one.
    let handPayoutRecorded: boolean | undefined;
    // The figure that belongs to that answer, from the same aggregate rather than a second query: what
    // a person is recorded as having paid this case by hand, in minor units. Absent for the same
    // reason the answer above is - a failed read, or a role the read never ran for - and never 0 in
    // its place, because 0 is this read claiming it asked the ledger and found nothing.
    let handPayoutRecordedMinor: number | undefined;
    // Admin only, beside the answer it belongs to: the reference is a fact about the platform's own
    // transfer, and the panel that reconciles it is the operator's.
    let handPayoutReference: string | null | undefined;
    // The memo on the ORDER's own hand-refund row, and its three states. It rides the case read
    // because the admin's panel is the screen a person opens after a payout, but it is a fact about
    // the order: the case's own payout sentence answers "did this case's payer claim get paid", and
    // this row does not answer that question - it is keyed to the order, with no case on it - so the
    // panel prints it beside that sentence rather than inside it.
    let handPayoutMemo: HandPayoutMemo | null = null;
    if (isAdmin) {
      const order = await prisma.orders.findUnique({
        where: { id: String(req.params.orderId) },
        select: {
          status: true,
          needsReconciliationAt: true,
          reconciliationReason: true,
          reconciliationKind: true,
          chargebackLostAt: true,
          chargebackLostMinor: true,
          refundSettledMinor: true,
          refundSettledBaseMinor: true,
          refundSettledAt: true,
          refundedMinor: true,
          refundStatus: true,
          refundOwedMinor: true,
        },
      });
      const block = handPayoutBlockedByDispute(order ?? {});
      handPayoutBlocked = block.blocked ? block.message : null;
      // A second refusal the panel could not see, and the one that made it promise a close the route
      // answers with "read the other case on this order". An order reading "refunded" is closed
      // without a payout only when the platform wrote a hand payout for it and no other case on it
      // was settled by that transfer (case-decision.ts, the refunded branch). With another case
      // already settled, the close is refused - so the sentence offering it is withheld here, in the
      // route's own words, rather than offered and refused after the click.
      //
      // Read only on the shape the route refuses on: "refunded" is the status that branch runs in,
      // and both reads below are the ones that branch makes, in the same order.
      if (!handPayoutBlocked && stateOf(order?.refundStatus) === "refunded") {
        const paidByHandOnOrder = await handPayoutRecordedForOrder(prisma, String(orderCase.orderId));
        if (paidByHandOnOrder) {
          const settledElsewhere = await countOrderCasesWhere(prisma, String(orderCase.orderId), (row) =>
            String(row.id) !== String(orderCase.id) && stateOf(row.refundStatus) === "manual_settled",
          );
          if (settledElsewhere > 0) handPayoutBlocked = HAND_PAYOUT_SECOND_CASE_MESSAGE;
        }
      }
      // Row 1302: the order's own state, for the screen that closes a case without a
      // payout. A no-refund close on a pending_payment order completes the sale, and
      // when it cannot, the order is stamped for the reconciliation queue - so the
      // panel has to be able to say which of those happened rather than leaving the
      // row looking exactly as it did before the click. Admin only: this is the
      // operator's copy of the order, not the buyer's or the seller's.
      orderStamp = {
        status: order?.status ?? null,
        needsReconciliationAt: order?.needsReconciliationAt ?? null,
        reconciliationKind: order?.reconciliationKind ?? null,
        reconciliationReason: order?.reconciliationReason ?? null,
      };
      const handPayoutFacts = await handPayoutRecordedFactsForCase(orderCase.id);
      handPayoutRecorded = handPayoutFacts.recorded;
      handPayoutRecordedMinor = handPayoutFacts.minor;
      handPayoutReference = await handPayoutReferenceForCase(orderCase.id);
      handPayoutMemo = await handPayoutMemoForOrder(prisma, String(orderCase.orderId));
      refundSettledMinor = order?.refundSettledMinor ?? null;
      orderRefundedMinor = order?.refundedMinor ?? null;
      refundSettledBaseMinor = order?.refundSettledBaseMinor ?? null;
      refundSettledAt = order?.refundSettledAt ?? null;
      orderRefundStatus = order?.refundStatus ?? null;
      orderRefundOwedMinor = order?.refundOwedMinor ?? null;
    }
    // The buyer's screens name a payer too, so the buyer's copy needs the same fact the admin's does.
    // It is the buyer's own money and there is nothing to withhold; the seller's copy stays without
    // it, because the seller's list is silent about a hand payout on purpose and a field nothing
    // reads is a field that drifts.
    //
    // A failed lookup leaves the key off rather than answering false. Both buyer screens print a
    // sentence that names a person only when this answer is `true`, so the failure reads as "no
    // payer named", which is true, where a `false` would be this read claiming it asked and found
    // nothing.
    if (isBuyer) {
      const buyerHandPayout = await handPayoutRecordedFactsForCase(orderCase.id).catch((err: unknown) => {
        logger.warning(
          `case read: hand payout lookup failed for case ${orderCase.id}: ${(err as Error)?.message ?? String(err)}`,
        );
        return undefined;
      });
      // The answer only. The figure beside it is the admin panel's - no buyer screen names a
      // figure a person paid, and a field nothing reads is a field that drifts (the rule the
      // seller's copy follows for both).
      handPayoutRecorded = buyerHandPayout?.recorded;
    }
    // Row 1302: whether the admin's reopen control may be offered, and if not, why - from
    // the reopen route's own refusal function, so the sentence on the screen is the
    // sentence the route would answer with. Only for a decided case: an open one has
    // nothing to reopen. Admin only, like the stamp above.
    let reopen: { available: boolean; refusal: { code: string; message: string } | null } | null = null;
    if (isAdmin && orderCase.decidedAt) {
      if (!canTransition(orderCase.status, "open")) {
        reopen = {
          available: false,
          refusal: { code: "CASE_NOT_REOPENABLE", message: `A case that is ${orderCase.status} cannot be reopened.` },
        };
      } else {
        // `reopenRefusalOf` is the POST's own refusal function, and it reads the shop's balance
        // itself - so the throw that would make the POST answer "a wallet figure could not be read"
        // also failed this read, and the operator got "this order's case could not be read" instead
        // of the sentence that says why. The copy #1870 added was reachable only by catching a race
        // between this read and the click.
        //
        // Caught for that error alone. Every other failure still fails the read, which is what the
        // notice is for: a case whose rows cannot be read is not a case to paint a panel about.
        try {
          const refusal = await reopenRefusalOf(prisma as any, orderCase, new Date());
          reopen = {
            available: refusal === null,
            refusal: refusal ? { code: refusal.code, message: reopenRefusalMessage(refusal) } : null,
          };
        } catch (error) {
          if ((error as any)?.code !== "WALLET_FIGURES_UNREADABLE") throw error;
          // The guard's own sentence, so the screen and the route answer with one wording.
          reopen = {
            available: false,
            refusal: { code: "WALLET_FIGURES_UNREADABLE", message: String((error as Error).message) },
          };
        }
      }
    }
    // The buyer's photos, as signed URLs minted for this read and for this reader. The
    // seller is on the list deliberately: their page asks them to answer about the item,
    // and asking someone to answer about damage they cannot see is a notice that cannot be
    // acted on. That is not the event log, which is the operator's notebook about the money
    // and stays out of a seller's copy. The file ids stay out of every client copy: a
    // reader gets a link that expires, not a handle on the object.
    const photos = (Array.isArray((orderCase as any).photos) ? ((orderCase as any).photos as any[]) : [])
      .map((photo) => signedCasePhotoUrl(photo && photo.path))
      .filter((url): url is string => Boolean(url))
      .map((url) => ({ url }));
    return res.status(200).json({
      case: shown,
      photos,
      // The seller's copy leaves the buyer's request out, and the log was where it still leaked: the
      // request writes the buyer's note and the admin's reason into `case_events`, and this response
      // hands `events` to every reader. The two kinds the request writes are filtered out for the
      // shop, so the null below is true rather than a front door with an open window beside it.
      events:
        isSeller && !isBuyer && !isAdmin
          ? events.filter((event) => !(REOPEN_REQUEST_EVENT_KINDS as readonly string[]).includes(String(event.kind)))
          : events,
      handPayoutBlocked,
      // Always a number: `caseHandRefundPrice` is what decides whether a figure may be named,
      // and it needs the marker to answer - 0 for a column that holds nothing, so a refunded
      // row with no marker comes back unprovable rather than absent. Omitting the key here
      // would let a markerless refunded row price the whole decision as owed, which is the
      // double pay that function exists to stop.
      refundSettledMinor: refundSettledMinor ?? 0,
      // The same read's committed figure, for the header above the panel - and admin-only, like the
      // order read that produces it. A buyer's or a seller's copy answers no order figures at all, so
      // a 0 here would be a claim about an order they were never shown: "nothing committed" on a row
      // that committed 50.00. Absent is the honest shape for a role the read never ran for, which is
      // the same rule `handPayoutRecorded` follows a few lines below.
      ...(isAdmin ? { orderRefundedMinor: orderRefundedMinor ?? 0 } : {}),
      refundSettledBaseMinor,
      refundSettledAt,
      orderRefundStatus,
      orderRefundOwedMinor,
      // Off the payload entirely for the seller and for a lookup that did not answer: an absent key is
      // the honest shape for both, and a `false` in its place is a claim about who paid.
      ...(handPayoutRecorded === undefined ? {} : { handPayoutRecorded }),
      // Beside the answer it belongs to, and absent for the same reasons - a failed read, the
      // buyer's copy, the seller's. A 0 is a real answer and it does travel: a successful read that
      // found no payout row sends 0, which is this read saying it asked and found nothing. The key
      // is off only when the read did not answer, so an absent key and a 0 stay distinguishable -
      // and both readers below require a figure above 0 before naming one, which is what keeps
      // "a person paid 0.00" off the screen.
      ...(handPayoutRecordedMinor === undefined ? {} : { handPayoutRecordedMinor }),
      // Absent for every role the read never ran for, like the answer above it - and null is a real
      // answer here: a payout recorded before the route required a reference carries none.
      ...(handPayoutReference === undefined ? {} : { handPayoutReference }),
      ...(handPayoutMemo === null ? {} : { handPayoutMemo }),
      orderStamp,
      reopen,
      reopenRequest,
      role: isAdmin ? "admin" : isBuyer ? "buyer" : "seller",
    });
  } catch (error: any) {
    // The case's own id is the one a conversion failure can name here: this route is asked about
    // one order, and the id the operator needs is the one the panel is already showing.
    // Authenticated, not admin-only: this route answers a buyer and a seller too, and the panel is
    // the admin's. The sentence follows the role the route itself computed a line above.
    return answerUnreadableCase(res, next, error, {
      caseId: (req.params?.orderId as string) ?? (req.params?.id as string) ?? null,
      audience: (req as any).user?.role === "admin" ? "admin" : "reader",
    });
  }
};

/** The admin asks the seller for something, which starts their 48 hours. */
export const requestSellerAnswer = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const adminId = String((req as any).user?.id);
    const { note } = req.body ?? {};
    const orderCase = await prisma.order_cases.findUnique({ where: { id: String(req.params.id) } });
    if (!orderCase) return sendApiError(res, 404, "That case does not exist.");
    if (orderCase.decidedAt) return sendApiError(res, 409, "This case is already decided.");
    if (!canTransition(orderCase.status, "awaiting_seller")) {
      return sendApiError(res, 409, `A case that is ${orderCase.status} cannot go back to the seller.`);
    }
    // Asking again from awaiting_seller is allowed and resets the clock: that is
    // what chasing a silent seller looks like.
    //
    // A new clock is a new round, so the escalation stamp from the round that just
    // ended is cleared. Without this, a case that reached an admin once could never
    // reach one again: the sweep's page and its claim both test that the stamp is
    // unset, so a re-chased case would sit past its new deadline forever with
    // nobody told. The case's own record keeps the earlier escalation as an event.
    const now = new Date();
    const dueAt = adminRequestDueAt(now);
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.order_cases.update({
        where: { id: orderCase.id },
        data: {
          status: "awaiting_seller",
          adminRequestAt: now,
          adminRequestDueAt: dueAt,
          escalatedAt: null,
          escalatedReason: null,
        },
      });
      await tx.case_events.create({
        data: {
          caseId: orderCase.id,
          at: now,
          actorType: "admin",
          actorId: adminId,
          kind: "admin_requested",
          fromStatus: orderCase.status,
          toStatus: "awaiting_seller",
          note: note ? String(note).slice(0, 1000) : null,
        },
      });
    });
    return res.status(200).json({ dueAt });
  } catch (error: any) {
    return next(error);
  }
};

export const decide = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const adminId = String((req as any).user?.id);
    const { outcome, amountMinor, reasonCode, note, lineIds } = req.body ?? {};
    const result = await decideCase({
      caseId: String(req.params.id),
      actorId: adminId,
      outcome: String(outcome ?? ""),
      amountMinor: amountMinor === undefined || amountMinor === null ? null : Number(amountMinor),
      // The order lines the refund gives back (row 804). Not coerced from a
      // single value: a caller that sends one line id as a bare string would be
      // read as a list of characters, and the decision would refuse a line of
      // "l" rather than refund what it named.
      lineIds: Array.isArray(lineIds) ? lineIds.map((id: unknown) => String(id)) : null,
      reasonCode: reasonCode ? String(reasonCode) : null,
      note: note ? String(note).slice(0, 1000) : null,
    });
    if (!result.ok) return sendApiError(res, result.code, result.message);
    return res.status(200).json(result);
  } catch (error: any) {
    return next(error);
  }
};

/**
 * Why a reopen would be refused on money, or null when nothing here stops it.
 *
 * Row 1302. The reopen route used to be the only place these three refusals existed,
 * so the screen could only learn them by pressing the button and being told no. The
 * route and the admin's case read now ask this one function, so the sentence a person
 * reads before the click is the sentence the route would have refused with, and the
 * two cannot drift. Read-only: it writes nothing, and the route calls it with its own
 * transaction's client so the answer cannot come from outside the transaction.
 */
// The settled figure the refusal below prices from only ever rises: order-refund-record.ts:62-80
// is its one writer and it increments, while the cap beside it comes back down whenever a
// reservation is released (the chargeback close in case-decision.ts, the reconciliation and
// orders writes, the release in order-refund-record.ts). So a row that settled once refuses a
// reopen for the rest of its life, even when the case asking has moved no money of its own -
// the "settled marker latches" row, found through the reviewer at d72db7f3.
// Accepted and recorded rather than fixed: the refusal is the safe direction, and the only way
// out of it would be a reversal path, which does not exist. tests/unit/reopen-refusal-settled-figure.spec.ts
// pins the shape (shapes 7 and 7b) so it stays a decision and does not drift into a bug report.
export type ReopenRefusal = {
  code:
    | "CASE_MONEY_OUT"
    | "CASE_EARNING_UNKNOWN"
    | "CASE_SELLER_DEBT"
    | "CASE_CHARGEBACK_LOST"
    | "CASE_PAYOUT_UNRECORDED";
  detail: string;
  /** The stamped decision's amount, so the sentence can name the money in question. */
  decisionAmountMinor?: number | null;
  availableMinor?: number;
  takeBackMinor?: number;
};

export const reopenRefusalOf = async (
  client: Prisma.TransactionClient,
  orderCase: any,
  now: Date,
): Promise<ReopenRefusal | null> => {
  // Money that has already gone back cannot be reopened into a second refund.
  // A reopen clears decidedAt and refundStatus and moves the generation, so the
  // next decision on this case computes a fresh refund key and the provider
  // pays again: two payments, both correctly recorded, which is the one shape
  // nothing in the ledger looks wrong for. Refusing here means a reopen after a
  // refund needs an explicit reversal path, which does not exist yet.
  //
  // What decides it is money that moved, and the field that records that is
  // refundSettledMinor. refundedMinor is a cap that also carries reservations: a cash
  // decision writes its amount there before anything is paid, so pricing this refusal
  // from it refuses on money that never left, and misses money that did.
  //
  // It used to price from refundedMinor less this case's own decision amount, which was
  // there so a plain manual_pending case could still be reopened. That subtraction is
  // what hid the dangerous shape: a case holding 80.00 whose 30.00 had already been paid
  // by hand subtracted the whole 80.00, found nothing outside the case, and let the reopen
  // through - which then released the 80.00 and let the next decision pay again over the
  // 30.00 that had moved. Pricing from the settled figure refuses that on its own, and
  // the plain case passes because its settled figure is zero, so the subtraction is gone
  // rather than corrected.
  //
  // Per decision, not order-wide. The order's settled figure only ever rises
  // (order-refund-record.ts, settledMarkerFor, is its one writer and it increments), while
  // the cap beside it comes back down whenever a reservation is released - so pricing this
  // refusal from that figure refused every later reopen on an order that had settled
  // anything in any earlier cycle, including a case whose own money never moved and one
  // that belonged to a different case entirely. That was the latch, and the money it was
  // protecting is this case's own: a reopen clears this decision and the next decision pays
  // a fresh amount, so what has to be refused is a reopen over the money THIS decision
  // already sent.
  //
  // The ledger answers that exactly, because a settlement's row carries the case and the
  // decision generation in its idempotency key: a provider refund is written under
  // `refundKey` by decideCase, and a hand payout under `${key}-settled` by
  // settleManualRefund, both of them the same key this function rebuilds from the case row.
  // Two exact-key reads on a unique column, so it costs what the settle's own
  // `settledAlready` read costs.
  //
  // A chargeback close leaves no row and reads as "this case settled nothing", which is
  // what it means: the bank returned the buyer's money, so nothing of ours went out under
  // this decision.
  const order = await client.orders.findUnique({ where: { id: orderCase.orderId } });
  const refundedSettledMinor = Math.max(0, Math.round(Number(order?.refundSettledMinor ?? 0)));
  const generation = caseGeneration(orderCase.reopenedAt);
  const decisionKey = orderCase.refundKey || caseRefundKey(String(orderCase.id), generation);
  const settledHere = await client.ledger_entries.findFirst({
    where: { OR: [{ idempotencyKey: decisionKey }, { idempotencyKey: `${decisionKey}-settled` }] },
    select: { id: true },
  });
  if (settledHere) {
    return {
      detail: `case ${orderCase.id} already settled the money this reopen would pay again (${decisionKey})`,
      code: "CASE_MONEY_OUT",
    };
  }
  // Rows settled before the platform ledger recorded them have no key to look up, so the
  // order-wide figure is still the only thing that can refuse those. The read below asks
  // for platform refund rows and hand-settled payouts and for nothing else: a movement
  // under this decision's key is answered above. A chargeback loss is not one of the two,
  // so an order whose only platform movement is a chargeback loss is refused by the figure
  // - the bank took the money back and the figure stands, which is the ruling - and the
  // sentence below says that rather than claiming the order has no movement at all.
  //
  // The figure may only be skipped when every movement it would be standing in for is
  // attributable to a case that carries its own stored key. The key arm above answers a
  // movement by rebuilding the key from the case row, and a row decided before this commit
  // stores no key: decide once at generation 0, refund it, reopen, and the rebuild asks for
  // the generation 1 key while the money sits under generation 0. The key arm finds nothing
  // and, before this count, the figure was skipped precisely because that generation 0
  // movement existed - so a reopen was allowed over money that had moved. A movement whose
  // case stores no key is therefore counted here and refused by the figure, which is the
  // conservative false refusal legacy rows already carry, and rows written after this
  // commit are answered by the key arm alone.
  const movements = await client.ledger_entries.findMany({
    where: { orderId: orderCase.orderId, account: "platform", entryType: { in: ["refund", "cod_settlement"] } },
    select: { caseId: true },
  });
  const movementCaseIds = Array.from(
    new Set(movements.map((row: any) => (row?.caseId ? String(row.caseId) : "")).filter(Boolean)),
  );
  const keyedCaseIds = new Set<string>(
    movementCaseIds.length === 0
      ? []
      : (
          await client.order_cases.findMany({
            where: { id: { in: movementCaseIds }, refundKey: { not: null } },
            select: { id: true },
          })
        ).map((row: any) => String(row.id)),
  );
  const movementsWithoutKey = movements.filter((row: any) => !row?.caseId || !keyedCaseIds.has(String(row.caseId))).length;
  if ((movements.length === 0 || movementsWithoutKey > 0) && refundedSettledMinor > 0) {
    return { detail: `order ${orderCase.orderId} has ${refundedSettledMinor} minor units settled as a refund`, code: "CASE_MONEY_OUT" };
  }
  // The status is the second reader, and it answers for rows the settled figure cannot:
  // "refunded" is written only when a refund went through, and it is written on rows whose
  // settled column predates the refund or was never filled. It refuses on the same fact and
  // keeps its own arm anyway, because it carries no amount: the sentence above would read
  // "0 minor units settled" over the one row where the amount is what the row cannot say.
  const refundedStatus = stateOf(order?.refundStatus) === "refunded";
  if (refundedStatus) {
    return { detail: `order ${orderCase.orderId} is marked refunded and records no settled amount, so the refund cannot be priced`, code: "CASE_MONEY_OUT" };
  }
  // A decision on this order that nobody has answered: a case decided over a day ago whose
  // payout was never recorded, stamped by the case sweep (case-sweep.job.ts,
  // handPayoutOverdueWhere) and shown on the admin's own refund-queue row.
  //
  // This is the one arm that refuses on a question rather than on a fact, and it is here
  // because the fact cannot exist. A hand payout made off the screen writes nothing at all -
  // no ledger key, no settled marker, no status - so every arm above reads a clean order and
  // lets the reopen through, and the next decision pays the buyer again over money that has
  // already gone out. The mark is what a person's decision leaves behind when the money has
  // not been accounted for, so a reopen on this order waits until a person says which it was.
  //
  // Both exits sit on the row the queue already shows, and each clears the mark in its own
  // write: the settle control, whose payout branch writes `handPayoutOverdueAt: null` in the
  // same transaction that writes `manual_settled` (case-decision.ts, settleManualRefund), or
  // POST /cases/:id/payout-not-recorded. A part payment is not an exit: the case stays
  // `manual_pending` with money still owed, so the mark keeps asking until the decision is
  // settled in full. The declaration keeps the case decided and the reservation standing and
  // re-arms the clock, so reopening stays the admin's decision rather than something this
  // guard forces.
  //
  // The false refusal this accepts, stated rather than discovered later: a reopen that has
  // nothing to do with the stuck case is refused until the stuck case is answered. That is
  // the same conservative direction the legacy arms above already take, and it is bounded
  // because both exits are on the row the admin is already looking at.
  // Read by the order id this case row carries, whichever type it holds. The typed filter this
  // replaces asked the column a question it cannot answer consistently: a row in hand may carry a
  // plain string (the shape six live rows had), and a typed `where` on a string either throws as
  // malformed or misses - and a miss here does not block the reopen, which is the permissive
  // direction. `readOrderCases` matches both types and takes the client, so the read stays inside
  // the transaction this decision is made in.
  const unrecordedPayout =
    (await readOrderCases(client, String(orderCase.orderId))).find(
      (row) => row.handPayoutOverdueAt !== null && row.handPayoutOverdueAt !== undefined,
    ) ?? null;
  if (unrecordedPayout) {
    return {
      // "not fully recorded", not "no payout has been recorded": the mark covers two states and
      // the sentence used to describe one of them. A part payment leaves the mark set - the
      // remainder is still owed - and after it the old words were false about the row they were
      // printed on, while the exit they named had already been taken.
      detail: `case ${unrecordedPayout.id} on order ${orderCase.orderId} was decided over a day ago and its payout is not fully recorded, so this reopen waits for that decision to be settled or declared unpaid`,
      decisionAmountMinor: unrecordedPayout.decisionAmountMinor ?? null,
      code: "CASE_PAYOUT_UNRECORDED",
    };
  }
  // A case the bank closed, reopened into a record of nothing.
  //
  // The chargeback-lost close writes the case as manual_settled and puts the clawback in
  // the case's refundReference; it writes nothing on the order on purpose, because no
  // money left our hands. A reopen clears the case's refundStatus and decisionAmountMinor,
  // so afterwards the case reads as one with no refund and the sentence saying the bank
  // returned the payment sits in a column no screen reads. The reopen buys nothing either:
  // while this loss stands, both the hand-payout path and the provider path refuse to send
  // money on this order, so a second decision could only be refused or recorded as another
  // payout that did not happen.
  //
  // Read from the shape the close produces - the case settled, a loss recorded on the order
  // - and not from the reference's prose, which is a sentence someone will reword. That
  // nothing settled on the order is not tested here: the two arms above have already
  // answered every row where it did, so a third test of the same figure would be a clause
  // no case could reach. A case still waiting to be paid (manual_pending) is left to those
  // arms too, because its money has not moved.
  // An order row this read could not find answers nothing, and the guard takes an object:
  // reading the loss columns off a missing row threw, which turned every reopen of a case
  // whose order could not be read into a 500 rather than the answer it gave before.
  const disputeOnOrder = handPayoutBlockedByDispute((order ?? {}) as any);
  const settledByBank =
    stateOf(orderCase.refundStatus) === "manual_settled";
  if (settledByBank && disputeOnOrder.blocked && disputeOnOrder.lost) {
    return {
      detail: `case ${orderCase.id} was closed because the bank returned the payment, and order ${orderCase.orderId} records that loss`,
      code: "CASE_CHARGEBACK_LOST",
    };
  }
  // The seller's side of the same question, which this handler never asked.
  //
  // A reopen re-freezes the order, and a frozen order's matured earning is held out
  // of the seller's available balance again. If the money is still in the wallet the
  // hold is legitimate and nothing is owed; if it is not, the hold turns the balance
  // negative - a debt for a refund the platform then pays out of its own pocket. So
  // the question is not "was a payout made" (a payout belongs to the shop and to no
  // order, so it cannot answer that) but "would re-holding this order put the wallet
  // into debt", which is the figure the pay path already asks for.
  //
  // Read through the transaction's own client, the way withdrawal-decide.ts reads it
  // before it pays, so the answer cannot come from outside the transaction.
  const shopId = order?.shopId ? String(order.shopId) : null;
  if (shopId) {
    const [ledgerRead, heldMinor, refundReservedMinor, pendingRows] = await Promise.all([
      readShopLedgerWithGaps(shopId, {}, client),
      heldMinorForShop(shopId, client),
      reservedRefundHoldMinorForShop(shopId, client),
      // Both id forms on the shop, for the reason `shop-wallet-figures` gives: these rows are
      // money the shop has already asked for, and the re-hold is priced against them.
      pendingRequestRowsFor(client, shopId, COUNTED_TOWARD_CAPS),
    ]);
    // A ledger the read could not convert is not a ledger to decide on: what a re-hold takes
    // back is a sum over these rows, and a row dropped from it moves the answer in whichever
    // direction it was signed. The reopen stops with a sentence a person can act on, and the
    // shop and the dropped ids go to the log so the refusal can be found afterwards.
    if (ledgerRead.gap.count > 0) {
      logger.error(
        `reopen of case ${orderCase.id} refused: shop ${shopId}'s ledger has ${ledgerRead.gap.count} row(s) with no readable date (${ledgerRead.gap.ids.join(", ")}), so the balance cannot be read in full`,
      );
      throw Object.assign(
        new Error(
          `This shop's ledger has ${ledgerRead.gap.count} row(s) with no readable date, so what re-holding this order would take cannot be worked out. The case was not reopened and nothing was changed; a person has to repair those rows first.`,
        ),
        { code: "SHOP_LEDGER_INCOMPLETE", droppedRows: ledgerRead.gap.count },
      );
    }
    const ledgerRows = ledgerRead.rows;
    // The one definition of what the cap statuses sum to (row 1220), read here through
    // the transaction's own client so the answer cannot come from outside it.
    const pendingRequestMinor = withdrawalWaitSplitOf(pendingRows as any[]).countedTowardCapsMinor;
    const availableMinor = walletBalanceOf(ledgerRows as any[], {
      now,
      heldMinor,
      pendingRequestMinor,
      refundReservedMinor,
    }).availableMinor;
    // What the re-hold would take back: this order's matured credit, less the
    // reversals and chargebacks already written against it. The same arithmetic
    // heldMinorForShop does per order once the row is frozen, applied here before it
    // is.
    let takeBackMinor = 0;
    for (const row of ledgerRows as any[]) {
      if (String(row?.orderId ?? "") !== String(orderCase.orderId)) continue;
      // This order's own rows: an amount that cannot be read refuses, rather than reading as zero
      // and letting the re-hold through on a take-back that is smaller than the money there.
      // The balance read above walks the same rows and refuses first, so this is the second net and
      // no case reaches it past that one - said here rather than dressed up as measured.
      const amount = rowAmountMinor(row?.amountMinor, "reopenTakeBackMinor");
      // Signed by direction, the way walletBalanceOf signs every row. Reading the
      // amount alone treats a debit as a credit: a debit earning - the shape row
      // 1053's writer produces when the fee share comes out negative - would be
      // added here and the reopen refused for money the order never had.
      // Anything that is not a debit is a credit: rows written before the
      // direction column existed carry none, and every row was a credit then. A
      // legacy credit read as a debit nets the take-back to zero and lets the reopen
      // through, which is the unsafe direction.
      const signed = row?.direction === "debit" ? -amount : amount;
      if (row?.entryType === SELLER_ENTRY.reversal || row?.entryType === SELLER_ENTRY.chargeback) {
        // Money already gone, so it nets whether or not the credit matured, which is
        // the rule heldMinorForShop follows once the row is frozen.
        takeBackMinor += signed;
        continue;
      }
      if (row?.entryType !== SELLER_ENTRY.earning) continue;
      if (signed > 0) {
        // Only a credit waits for its maturity: money the platform has not handed
        // over yet cannot be taken back.
        const at = row?.availableAt ? new Date(row.availableAt).getTime() : null;
        if (at === null || Number.isNaN(at) || at > now.getTime()) continue;
      }
      takeBackMinor += signed;
    }
    takeBackMinor = Math.max(0, takeBackMinor);
    // No earning row at all is not zero: it is an order whose money the wallet never
    // recorded, so nothing here can say what a re-hold would take. case-release
    // refuses the same state as earning_unknown rather than writing a zero, and this
    // mirrors it - the platform has already decided that an unknown earning is not
    // something to treat as nothing.
    const hasEarning = (ledgerRows as any[]).some(
      (row) => String(row?.orderId ?? "") === String(orderCase.orderId) && row?.entryType === SELLER_ENTRY.earning,
    );
    if (!hasEarning) {
      return { detail: `order ${orderCase.orderId}: the wallet holds no earning row for it, so a re-hold cannot be weighed`, code: "CASE_EARNING_UNKNOWN" };
    }
    if (takeBackMinor > 0 && availableMinor < takeBackMinor) {
      return { detail: `order ${orderCase.orderId}: re-holding it would take back ${takeBackMinor} minor units the shop does not hold (available ${availableMinor})`, code: "CASE_SELLER_DEBT", availableMinor, takeBackMinor };
    }
  }
  return null;
};

/** The sentence an admin reads for a refusal: the route's response and the panel's line. */
export const reopenRefusalMessage = (refusal: ReopenRefusal): string => {
  if (refusal.code === "CASE_MONEY_OUT") {
    return "Money has already gone back on this order, so this case cannot be reopened. A reversal has to happen first.";
  }
  if (refusal.code === "CASE_CHARGEBACK_LOST") {
    return "This case closed because the bank returned the buyer's payment through a chargeback, and nothing was paid by hand. Reopening it would erase that record and leave the case showing no refund at all. Nothing on this order can be paid out while the loss stands, so it stays closed.";
  }
  if (refusal.code === "CASE_PAYOUT_UNRECORDED") {
    // True whether nothing or only part of the payout has been recorded, because the mark covers
    // both: a part payment leaves the case `manual_pending` with the remainder owed and the mark
    // standing, so the old sentence claimed no payout had been recorded over money that had. The
    // decision's own amount is the figure it can name without doing the settle's arithmetic in a
    // sentence - the remainder is what the settle control prices, and the sentence sends the
    // operator there rather than computing a second answer to the same question.
    const decision = Number(refusal.decisionAmountMinor);
    const decidedFor =
      Number.isFinite(decision) && decision > 0 ? ` Its decision was for ${formatEgp(decision / 100)}.` : "";
    return `A decision on this order was made over a day ago and its payout is not fully recorded.${decidedFor} A hand payout made outside this screen leaves no record here, so part or all of that money may already have gone out, and reopening would pay the buyer a second time. Open that case and use its settle control, which prices what is still owed, or declare that none was recorded - then reopen this one.`;
  }
  if (refusal.code === "CASE_EARNING_UNKNOWN") {
    return "The seller's earning for this order could not be found, so there is no way to tell what re-holding it would take back. The case was not reopened and nothing was changed.";
  }
  const available = Math.max(0, Math.round(Number(refusal.availableMinor) || 0));
  const takeBack = Math.max(0, Math.round(Number(refusal.takeBackMinor) || 0));
  return `The seller's wallet holds ${formatEgp(available / 100)} of the ${formatEgp(takeBack / 100)} this order's earning would take back if it were held again, short by ${formatEgp(Math.max(0, takeBack - available) / 100)}. Reopening would put the wallet into debt for money the seller no longer holds, so the case was not reopened and nothing was changed.`;
};

/** An admin reopens a decided or closed case on new facts. */
/**
 * The buyer asks for a decided case to be looked at again.
 *
 * One ask per case, seven days, evidence required, and the admin decides - the rules live in
 * packages/utils/case-reopen-request.ts and this handler only carries them to the database. It is
 * deliberately not a reopen: nothing here writes the case's status, clears a decision or moves money.
 * The admin's own reopen route is still the only thing that reopens a case, and it marks this row
 * accepted when it does.
 *
 * The row is written inside a transaction that re-reads the case's request first, because "one ask"
 * has to be true under two clicks in the same second as well as under two clicks a day apart: the
 * read above the transaction and the write inside it are two instants, and the second one is the one
 * that decides. There is no unique index on caseId behind it yet, so this re-read is the whole of the
 * rule under a race - the schema says so too, and the index is the deploy step the row still owes.
 */
export const requestCaseReopen = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String((req as any).user?.id ?? "");
    if (!userId) return sendApiError(res, 403, "Sign in to ask about this case.");
    const orderId = String(req.params.orderId);
    if (!/^[0-9a-f]{24}$/i.test(orderId)) return sendApiError(res, 400, "That is not an order id.");
    const caseId = await findOrderCaseId(orderId);
    if (!caseId) return sendApiError(res, 404, "No case is open for this order.");
    const orderCase = await prisma.order_cases.findFirst({
      where: { id: caseId },
      orderBy: { openedAt: "desc" },
    });
    if (!orderCase) return sendApiError(res, 404, "No case is open for this order.");
    // The buyer's own case only. A seller or another buyer asking is refused before the rules run,
    // because the window and the one-ask rule are not questions about somebody else's case.
    if (String(orderCase.userId) !== userId) return sendApiError(res, 403, "This case is not on your account.");

    const now = new Date();
    const note = String(req.body?.note ?? "").trim().slice(0, 2000);
    const photos = Array.isArray(req.body?.photos) ? req.body.photos.slice(0, 6) : undefined;
    const order = await prisma.orders.findUnique({
      where: { id: orderCase.orderId },
      select: { estimatedDeliveryAt: true },
    });
    const deliveryDueAt = order?.estimatedDeliveryAt ?? null;
    const window = reopenWindowOf({ decidedAt: orderCase.decidedAt, deliveryDueAt });
    const existing = await prisma.case_reopen_requests.findFirst({ where: { caseId: orderCase.id } });
    const refusal =
      reopenRequestRefusalOf({ decidedAt: orderCase.decidedAt, deliveryDueAt, existing, now }) ??
      reopenRequestNoteRefusalOf(note);
    if (refusal) {
      return sendApiError(res, 409, reopenRequestRefusalSentence(refusal, window?.endsAt ?? null));
    }
    if (!window) return sendApiError(res, 409, "This case has no decision to look at again yet.");

    const written = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const claimed = await tx.case_reopen_requests.findFirst({ where: { caseId: orderCase.id } });
      if (claimed) return null;
      const row = await tx.case_reopen_requests.create({
        data: {
          caseId: orderCase.id,
          orderId: orderCase.orderId,
          userId,
          shopId: orderCase.shopId,
          requestedAt: now,
          note,
          ...(photos && photos.length ? { photos } : {}),
          status: "requested",
          windowEndsAt: window.endsAt,
        },
      });
      // On the case's own record, in the same transaction: the admin's case read is what a person
      // works from, and a request that exists only in its own collection is a request nobody sees.
      await tx.case_events.create({
        data: {
          caseId: orderCase.id,
          at: now,
          actorType: "buyer",
          actorId: userId,
          kind: REOPEN_REQUEST_EVENT_KINDS[0],
          fromStatus: orderCase.status,
          toStatus: orderCase.status,
          note: `the buyer asked for this case to be looked at again: ${note}`.slice(0, 1200),
        },
      });
      return row;
    });
    if (!written) {
      return sendApiError(res, 409, reopenRequestRefusalSentence("ALREADY_REQUESTED", window.endsAt));
    }
    return res.status(201).json({
      success: true,
      request: {
        status: written.status,
        requestedAt: new Date(written.requestedAt).toISOString(),
        windowEndsAt: new Date(written.windowEndsAt).toISOString(),
      },
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * The admin answers a buyer's request with a refusal.
 *
 * Accepting is the reopen route's own act - an admin who agrees presses the reopen the case already
 * offers, and that route marks the request accepted in its transaction - so this handler exists for
 * the other answer, which had nowhere to go. A refusal writes the admin's words back to the buyer,
 * because "your request was refused" with no reason is the dead end this surface exists to remove.
 */
export const refuseCaseReopenRequest = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const adminId = String((req as any).user?.id ?? "");
    const reason = String(req.body?.reason ?? "").trim().slice(0, 1000);
    if (!reason) return sendApiError(res, 400, "Say why, so the buyer reads an answer rather than a door closing.");
    const request = await prisma.case_reopen_requests.findFirst({
      where: { caseId: String(req.params.id) },
      orderBy: { requestedAt: "desc" },
    });
    if (!request) return sendApiError(res, 404, "No reopen request is waiting on this case.");
    const now = new Date();
    const refused = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const claimed = await tx.case_reopen_requests.updateMany({
        where: { id: request.id, status: "requested" },
        data: { status: "refused", decidedAt: now, decidedBy: adminId, refusalReason: reason },
      });
      // The count is the claim: two admins answering at once must not both write, and a second
      // refusal over the first is a different answer to the same question.
      if (claimed.count !== 1) return false;
      await tx.case_events.create({
        data: {
          caseId: request.caseId,
          at: now,
          actorType: "admin",
          actorId: adminId,
          kind: REOPEN_REQUEST_EVENT_KINDS[1],
          note: `the admin did not reopen this case: ${reason}`.slice(0, 1200),
        },
      });
      return true;
    });
    if (!refused) return sendApiError(res, 409, "That request was already answered.");
    return res.status(200).json({ success: true, status: "refused" });
  } catch (error) {
    return next(error);
  }
};

export const reopenCase = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const adminId = String((req as any).user?.id);
    const orderCase = await prisma.order_cases.findUnique({ where: { id: String(req.params.id) } });
    if (!orderCase) return sendApiError(res, 404, "That case does not exist.");
    if (!canTransition(orderCase.status, "open")) {
      return sendApiError(res, 409, `A case that is ${orderCase.status} cannot be reopened.`);
    }
    const now = new Date();
    // A cash decision held its amount as a reservation until an admin paid it out.
    // Reopening says the payout is not happening, so the reservation has to come
    // back off or the order can never refund that amount again. The release only
    // takes what is there, so reopening twice cannot take it twice.
    const releaseRefused: string | null = null;
    // The client type, not any. The two refund reads inside this transaction decide
    // whether a reopen is refused, and under `tx: any` a mistyped field name
    // compiled and read undefined at runtime.
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const refusal = await reopenRefusalOf(tx, orderCase, now);
      if (refusal) {
        throw Object.assign(new Error(refusal.detail), refusal);
      }
      // Row 2077. The release is gated on the trimmed status, like the two arms above it in
      // reopenRefusalOf (:1512 and :1538) and like the clear below, which matches the value
      // the row carries rather than the literal. A strict compare here skipped the release on
      // a row stored as "manual_pending " and then let the rest of this transaction run: the
      // case was cleared, the order's status clear matched, and the order kept refundedMinor
      // carrying a reservation with nothing left naming it. The helper the release calls
      // already accepts a padded read (reservationHoldingStatusClause), so the only thing
      // between that row and its money coming back off was this comparison.
      if (stateOf(orderCase.refundStatus) === "manual_pending" && Number(orderCase.decisionAmountMinor ?? 0) > 0) {
        const released = await releaseRefundedMinor({
          tx,
          orderId: orderCase.orderId,
          amountMinor: Math.round(Number(orderCase.decisionAmountMinor)),
          // The decision being undone, by the same id the commit side wrote its event under: the
          // case and the round it was decided in. The generation is read before the reopen writes
          // `reopenedAt`, because the stamp the reopen is about to set belongs to the round that
          // starts here and not to the one whose reservation this release takes back.
          discriminator: `${caseDecisionRefundEventId(orderCase.id, caseGeneration(orderCase.reopenedAt))}:released`,
          actorType: "admin",
          actorId: adminId,
        });
        if (!released.ok && released.reason === "conflict") {
          // The release is a compare-and-set on the figure and the status the transaction
          // read, so a conflict means the row is no longer the one this case recorded: its
          // refund status is not a state a reservation sits in. That is a refusal an operator
          // can act on, not a write conflict to throw through to next(): the admin read a case
          // that says the order is holding their decision's amount, and the order no longer
          // agrees.
          //
          // It leaves as the same refusal the clear below raises when it misses, and it names
          // the status the release actually read, because that status is the whole of the
          // condition: the figure half compares the Int it read with the integer it rounds to,
          // so through this app it cannot miss. One condition, one sentence - the operator
          // reads which status stopped it either way.
          throw Object.assign(
            new Error(
              `order ${orderCase.orderId} holds refund status ${released.refundStatus ?? "unset"} instead of the manual_pending this case owns`,
            ),
            { code: "CASE_ORDER_MOVED", orderRefundStatus: released.refundStatus ?? null },
          );
        }
        if (!released.ok) {
          // The reservation could not come back off, so the reopen does not happen.
          //
          // It used to proceed: the case was reopened with its refundStatus cleared
          // while the order still carried the reservation. The next reopen of that
          // case then computed the amount it holds as zero against a refundedMinor
          // that still counted the hold, and was refused for money that never left -
          // and the only release there was sat behind this refusal, so no route could
          // ever take the hold off. A refusal whose advice nothing can carry out is
          // worse than the refusal itself: this one fails closed, and the admin is
          // told the reservation is what stopped it.
          //
          // The conflict reason left above, so the only refusal that reaches this line is
          // nothing_to_release - and that reason means the order records LESS than the case held,
          // because it is the only way the release refuses: `recorded < amountMinor`. The sentence
          // here used to say the order "still counts the N minor units this case was holding",
          // which asserts the opposite of the state it is shown in, on the one screen where a
          // person decides whether there is a hold to chase. It names both figures instead, from
          // the release's own read, so a reader can tell a row that was already released from one
          // that never held the amount.
          //
          // The figures here stay in minor units: this line is the log, where the reader is already
          // in the numbers, and the answer the admin sees formats them (the handler arm below).
          const heldMinor = Math.round(Number(orderCase.decisionAmountMinor));
          throw Object.assign(
            new Error(
              released.reason === "order_missing"
                ? `order ${orderCase.orderId} could not be read, so the reopen found no hold to release`
                : `order ${orderCase.orderId} records ${released.recordedMinor} minor units, less than the ${heldMinor} this case was holding, so the reopen found no hold to release`,
            ),
            {
              code: "CASE_RESERVATION_HELD",
              heldMinor,
              // Null, not zero, for a row that is not there: zero is a statement about a row that
              // exists, and the admin's sentence must not make it about one that does not.
              recordedMinor: released.reason === "order_missing" ? null : released.recordedMinor,
            },
          );
        }
      }
      // The row this admin read, or nothing. A decision landing between that read
      // and this write changes the status and writes decidedAt; a second reopen
      // changes them too. Without the pin the later write lands on a row the admin
      // never saw - a case decided seconds ago reopened by someone acting on a
      // stale page. The transaction is left with nothing written, including the
      // reservation release above.
      const moved = await tx.order_cases.updateMany({
        where: {
          id: orderCase.id,
          status: orderCase.status,
          ...(orderCase.decidedAt
            ? { decidedAt: orderCase.decidedAt }
            : { AND: [unset("decidedAt")] }),
        },
        // Reopening starts a new round of the case's life, so the stamp from the
        // round that ended is cleared: the sweep's page and its claim both read the
        // stamp as "this round already reached a person", and a reopened case that
        // kept it could never reach one again. sellerAnsweredAt goes too, because it
        // names the round that ended - left in place, the answered-case pass would
        // tell the admin who just reopened the case that a seller had answered it.
        data: {
          status: "open",
          reopenedAt: now,
          reopenedBy: adminId,
          decidedAt: null,
          refundStatus: null,
          // The close this named ended with the round that is being reopened, so the case stops
          // claiming it. Left set, the seller's card would explain a case that is open again.
          refundCloseReason: null,
          decisionAmountMinor: null,
          escalatedAt: null,
          escalatedReason: null,
          sellerAnsweredAt: null,
          // The hand-payout clock is the same kind of stamp: it says "this round's decision
          // has waited a day", and the round it describes is the one being reopened. Left in
          // place, a reopened case would carry a mark for a decision that no longer exists,
          // and the refund queue would print it until the next decision cleared it.
          handPayoutOverdueAt: null,
        },
      });
      if (moved?.count !== 1) {
        throw Object.assign(
          new Error(`case ${orderCase.id} changed while it was being reopened`),
          { code: "CASE_MOVED" },
        );
      }
      // The order leaves the queue with the decision that put it there: a
      // reopened case has no hand refund waiting, and a row nobody can clear is
      // a list nobody can finish. Guarded on this case's own status, and the count
      // is read, because the two ways the guard misses are not the same fact. A
      // decision that refunded nothing never put a refund on the order at all, so
      // a miss there is benign and the reopen goes ahead. But the provider moves
      // the order too - the webhook flips an unattributed refund to "manual" - and
      // resetting the case then would drop its manual_pending while the order kept
      // a refund-queue row owing the whole total with no case behind it, and a new
      // decision on the reopened case could pay that total again on top of it. So
      // a miss with a refund still on the order rolls the whole reopen back and
      // says which refund the order holds instead.
      // The notice stamp goes first and in its own compare-and-set: it belongs to the
      // hand refund this reopen ends, and a case reopened on new facts can decide
      // another one, which the admins have to hear about. The status write below
      // changes the value this clear matches on, and its count decides whether that
      // write may run: a clear that matched nothing means the order was not the one
      // this reopen read.
      const rearmed = await tx.orders.updateMany({
        where: { id: orderCase.orderId, refundStatus: "manual_pending" },
        data: { refundNotifiedAt: null },
      });
      if (rearmed?.count !== 1) {
        // The count is read, and it decides the same way the status write's own miss
        // decides: a clear that matched nothing is benign only when the order carries
        // no refund status at all - a decision that refunded nothing never put one
        // there, and a reopen of that case must still work. Any other value means the
        // order moved since this reopen read it, and the status write below would then
        // drop a refund this case does not own.
        const current = await tx.orders.findUnique({
          where: { id: orderCase.orderId },
          select: { refundStatus: true },
        });
        if ((current?.refundStatus ?? null) !== null) {
          throw Object.assign(
            new Error(`order ${orderCase.orderId} was not holding the manual_pending this case's notice was stamped for`),
            { code: "CASE_ORDER_MOVED" },
          );
        }
      }
      // The figure the order carries now, read inside this transaction: the reopen decides the
      // status from it (row 4,439), and a figure read outside would be a second instant. The
      // reservation above has already come off, so this is what the row keeps.
      const closingRow = await tx.orders.findUnique({
        where: { id: orderCase.orderId },
        select: { refundedMinor: true, refundSettledMinor: true },
      });
      const refundClose = refundCloseWrite({
        refundedMinor: closingRow?.refundedMinor ?? null,
        refundSettledMinor: closingRow?.refundSettledMinor ?? null,
        now,
        providerSaidNone: true,
      });
      const cleared = await tx.orders.updateMany({
        where: { id: orderCase.orderId, refundStatus: "manual_pending" },
        data: {
          // A row whose own figure records money that went back keeps the refund priced: the
          // reopen withdraws the decision, not the money (row 4,439). The marker says the provider
          // reported none on a row that says otherwise.
          ...(refundClose.keepsStatus
            ? {
                refundStatus: "refunded",
                refundSettledMinor: refundClose.settledMinor,
                ...(refundClose.saidNoneAt ? { refundProviderSaidNoneAt: refundClose.saidNoneAt } : {}),
              }
            : { refundStatus: null }),
          refundOwedMinor: null,
          refundSettledBaseMinor: null,
          refundNote: null,
        },
      });
      if (cleared?.count !== 1) {
        // What the order carries instead decides this. Nothing at all is the
        // benign miss the guard was written for: a decision that refunded nothing
        // never put a refund on the order, and a reopen of that case must still
        // work. Anything else is a refund this reopen cannot account for.
        const current = await tx.orders.findUnique({
          where: { id: orderCase.orderId },
          select: { refundStatus: true },
        });
        const holds = current?.refundStatus ?? null;
        if (holds !== null) {
          throw Object.assign(
            new Error(
              `order ${orderCase.orderId} holds refund status ${holds} instead of the manual_pending this case owns`,
            ),
            { code: "CASE_ORDER_MOVED", orderRefundStatus: holds },
          );
        }
      }
      // The buyer's request, when this reopen is the answer to one. The count is read rather than
      // dropped: it is what decides whether the event below says the admin answered a request or
      // reopened a case nobody asked about, and the buyer's own screen reads the row this writes.
      const answeredRequest = await tx.case_reopen_requests.updateMany({
        where: { caseId: orderCase.id, status: "requested" },
        data: { status: "accepted", decidedAt: now, decidedBy: adminId },
      });
      const adminNote = req.body?.note ? String(req.body.note).slice(0, 1000) : null;
      await tx.case_events.create({
        data: {
          caseId: orderCase.id,
          at: now,
          actorType: "admin",
          actorId: adminId,
          kind: "reopened",
          fromStatus: orderCase.status,
          toStatus: "open",
          note: answeredRequest.count === 1
            ? `${adminNote ?? "reopened"}; this was the buyer's request to look at the case again`
            : adminNote,
        },
      });
      // The mark goes in with the reopen, the way the open path takes it. A reopen
      // that committed and then failed to freeze left an open case whose order had
      // no mark, so the refund and cancel paths could pay out a case an admin had
      // just reopened. Nothing repaired it: the sweep's missing-freeze query reads
      // the case's own fundsFrozenAt, a released case keeps that stamp, and so the
      // sweep never selects a reopened case. The state lasted until a person
      // noticed. If the freeze throws now, the reopen rolls back with it and the
      // case stays the decided case the admin read.
      await setFundsFrozen({ orderId: orderCase.orderId, caseId: orderCase.id, frozen: true, now, tx });
    });
    // Nothing is cleared here, and that is the cut rather than an omission. The marker a decision
    // left names the round it recorded; the next decision's claim reads that round and treats an
    // earlier one as spent, so a reopened case is decidable again without the reopen deleting
    // anything. While the reopen did delete, the compare was exercised only by a mutation - a reopen
    // landing inside a decision's post-commit tail cleared a marker that was about to be rewritten -
    // and never by the ordinary path.
    return res.status(200).json({ reopened: true, reservationReleased: releaseRefused === null });
  } catch (error: any) {
    // Why the sentence below is allowed to say nothing was changed: no write and no externally
    // visible effect is reachable from the transaction body above, and every write in it goes
    // through `tx`. `setFundsFrozen` is the caller that would falsify it - it opens its own
    // transaction when `tx` is absent, so this holds because `tx` is passed and would stop holding
    // the moment a caller dropped it. A provider call, an email, a cache write or a ledger sync
    // added inside that block would break it the same way, and this sentence has to change with
    // it.
    if (
      error?.code === "CASE_MONEY_OUT" ||
      error?.code === "CASE_EARNING_UNKNOWN" ||
      error?.code === "CASE_SELLER_DEBT" ||
      // A case the bank closed. The arm and its sentence have both existed since the close was
      // written - `CASE_CHARGEBACK_LOST` is in the union and `reopenRefusalMessage` answers for
      // it - but the code was never in this list, so a reopen over such a case threw, missed
      // every branch here and left through `next` as a 500. The admin read a server error where
      // the sentence says why the case stays closed.
      error?.code === "CASE_CHARGEBACK_LOST" ||
      // Row 2337, the same class in the same place on the same night: the arm that refuses a
      // reopen over a decided payout nobody recorded throws like the others, so without its code
      // here the refusal left through `next` as a 500 and the admin read a server error instead
      // of the sentence naming the two exits. A refusal that exists and matches no branch goes
      // out as a 500, and there were two of them.
      error?.code === "CASE_PAYOUT_UNRECORDED"
    ) {
      return sendApiError(res, 409, reopenRefusalMessage(error as ReopenRefusal));
    }
    if (isConversionFailure(error)) {
      // The gap read runs inside the reopen's transaction, and a statement that fails leaves
      // that transaction unable to run the recovery reads that would say which row it was. So
      // the conversion failure can arrive here with no gap in hand: find the rows outside the
      // transaction, log them, and answer the same refusal rather than a 500.
      const refusedCaseId = String((req as any).params?.id ?? "");
      const caseRow = await prisma.order_cases
        .findUnique({ where: { id: refusedCaseId }, select: { shopId: true } })
        .catch(() => null);
      const refusedShopId = caseRow?.shopId ? String(caseRow.shopId) : "";
      const unreadable = refusedShopId
        ? await findLedgerRowsWithoutCreatedAt(refusedShopId, prisma)
        : { count: 0, ids: [] as string[] };
      // The widen classifies every inconsistent-column failure, and some of them are about the
      // request rather than about a value in this shop's ledger: a malformed id raises P2023 and
      // names no column at all. The sentence below is only true when there is a row it is about,
      // so with no unreadable row this leaves through the middleware's own arm, which says what is
      // true of a request fault. The count alone is the test: a row whose amount will not convert
      // is invisible to a read that only looks for rows it cannot date, and the sentence would
      // still print a zero about dates.
      if (unreadable.count === 0) return next(error);
      logger.error(
        `reopen of case ${refusedCaseId} refused: shop ${refusedShopId}'s ledger has ${unreadable.count} row(s) with no readable date (${unreadable.ids.join(", ")}), so the balance cannot be read in full`,
      );
      return sendApiError(
        res,
        409,
        `This shop's ledger has ${unreadable.count} row(s) with no readable date, so what re-holding this order would take cannot be worked out. The case was not reopened and nothing was changed; a person has to repair those rows first.`,
      );
    }
    if (error?.code === "SHOP_LEDGER_INCOMPLETE") {
      // The ledger read at the top of the transaction found rows it could not place in time,
      // so what a re-hold would take back cannot be worked out. A refusal with the count in
      // it, not a 500: the admin can act on "some rows need repairing", and nothing in the
      // transaction has been written when this is thrown.
      return sendApiError(res, 409, error.message);
    }
    if (error?.code === "CASE_RESERVATION_HELD") {
      // The figures, formatted, the way CASE_ORDER_HELD below answers with its own sentence: the
      // fixed copy that used to sit here said the amount "could not be released" and told the admin
      // to check the order's refunded total, without saying which figure the order held or how far
      // short of the case's it was - so a row already released and a row that never held the amount
      // read identically, which are two different jobs for whoever picks it up.
      //
      // Minor units are what the throw carries and the log prints; a money screen gets the currency.
      // "records 10000 minor units" beside copy that formats every other figure reads as ten
      // thousand pounds to anyone glancing at it, and a hundredfold error on a money screen is worse
      // than the vague sentence it replaced.
      if (error.recordedMinor === null || error.recordedMinor === undefined) {
        return sendApiError(
          res,
          409,
          "The order this case was holding money on could not be read, so the case was not reopened and nothing was changed.",
        );
      }
      return sendApiError(
        res,
        409,
        `This order records ${formatEgp(Number(error.recordedMinor) / 100)}, less than the ${formatEgp(Number(error.heldMinor ?? 0) / 100)} this case was holding, so there was no hold to release. The case was not reopened and nothing was changed.`,
      );
    }
    if (error?.code === "CASE_ORDER_HELD") {
      // The refusal has three arms and the sentence names the one that missed: another
      // case holds the order, it was cancelled, or its refund is pending. The fixed copy
      // that used to be here said "another case is open" for all three, which sent an
      // admin reopening a legitimate case looking for a case that is not there.
      return sendApiError(res, 409, `${error.message}. Nothing was changed.`);
    }
    if (error?.code === "CASE_MOVED") {
      return sendApiError(
        res,
        409,
        CASE_MOVED_ON_REOPEN_MESSAGE,
      );
    }
    if (error?.code === "CASE_ORDER_MOVED") {
      // One sentence, and two policies behind it. The clear below treats a row with no status
      // as the benign miss it was written for and does not throw; the release refuses on it,
      // because a reservation it cannot see the state of is not one to take money off. So a
      // case whose order carries no status reads "(it reads \"unset\")" here. That asymmetry is
      // deliberate and the refusal is the safe half of it, not an oversight.
      return sendApiError(
        res,
        409,
        `This order's refund is no longer the one this case is holding (it reads "${error.orderRefundStatus ?? "unset"}"), so the case was not reopened and nothing was changed. Check the order's refund before trying again.`,
      );
    }
    // A reopen that loses its transaction to another writer, in two shapes that are NOT the same
    // fact and must not share a sentence.
    //
    // P2028 first, because its timeout arm is client-side: the transaction can time out while its
    // commit is in flight, and then the client is told the transaction expired about one the
    // server committed. Nobody has shown that on this stack, but a sentence asserting nothing
    // changed would be false in exactly that window, on a money path. So this arm says only what
    // holds in every outcome - the reopen was not confirmed, it may or may not have gone through,
    // reload and look before trying again - and it names no party: the timeout is the
    // transaction's own five-second budget, not evidence about the database.
    //
    // The retry condition is the DECIDED state, not the open one: a reopen that landed leaves the
    // case open, so telling a person to retry while it is open would point them at the one state
    // where retrying is wrong, and the status pin would then answer them with the nothing-changed
    // sentence - the opposite of what had just happened to them.
    if (error?.code === "P2028") {
      return sendApiError(
        res,
        409,
        "The reopen took too long to confirm. It may or may not have gone through; reload the case and check whether it still shows the decision before trying again.",
      );
    }
    // P2034 and the driver's own conflict forms: the abort is server-side and the transaction
    // rolled back, which the money lane measured at all seven write positions - the rows were
    // exactly as they were, and the only row that differed was the second connection's own
    // committed write, outside this transaction. Nothing was written, so this is the same fact
    // the CASE_MOVED sentence describes. Not retried: the abort is the answer, and reloading
    // shows the state the other writer left. Not widened to every code either - P2002 and P2025
    // still reach next(error), because a duplicate key or a missing row is not a conflict.
    // No local label arm: the shared predicate already tests errorLabels for
    // TransientTransactionError, along with P2034, the driver's own conflict codes and the
    // message arms. A second `||` here reads as though the shared answer were narrower than it
    // is, and the next reader trusts the shorter list.
    if (isWriteConflict(error)) {
      return sendApiError(
        res,
        409,
        CASE_MOVED_ON_REOPEN_MESSAGE,
      );
    }
    return next(error);
  }
};

/** An admin confirms the cash payout for a decided case actually happened. */
export const settleRefund = async (req: Request, res: Response) => {
  try {
    const adminId = String((req as any).user?.id);
    const result = await settleManualRefund({
      caseId: String(req.params.id),
      adminId,
      reference: req.body?.reference ? String(req.body.reference).slice(0, 200) : null,
      // Passed through raw, not parsed here: the settle reads it, refuses a figure it cannot
      // read and names both the figure and the remainder. A route that dropped an unparseable
      // amount would settle the whole decision on the strength of a field nobody read.
      amountMinor: req.body?.amountMinor ?? null,
    });
    // The reason travels with the sentence: the panel reads a 409 differently when
    // the refusal is "someone else settled it" than when it is the route saying no.
    if (!result.ok) return sendApiError(res, result.code, result.message, { reason: result.reason });
    // An ok that paid nothing is a real outcome of this route: the money had
    // already gone back, so the case was closed as settled. The screen has to be
    // able to tell that apart from a hand payout it just recorded.
    return res.status(200).json({ settled: true, closedWithoutPayout: result.closedWithoutPayout ?? null });
  } catch (error: any) {
    // The admin reads this response. A driver message carries a file path and a
    // code excerpt, so the detail goes to the log and the admin gets a sentence.
    console.error("settle refund failed", error);
    return sendApiError(res, 500, "The settlement could not be recorded. Nothing more was written; reload and try again.");
  }
};

/**
 * A person looked at a decided payout and says the money never went out.
 *
 * The case sweep marks a decided case whose hand payout nobody has recorded a day after the
 * decision (`handPayoutOverdueAt`), and the admin's refund queue shows the mark with both
 * exits named. Settling is one exit and reopening is the other, and neither says the thing
 * that has to be said on a row where a person paid cash and never clicked: that nothing was
 * recorded. Without this route the only way to clear the mark was to reopen the case, which
 * throws away the decision, or to settle it, which claims money went out.
 *
 * What it writes is the answer and nothing about the money: the case stays `decided`, the
 * reservation stays where the decision put it, and no order column moves. The clock is
 * re-armed rather than stopped - the sweep's own where-clause counts a declaration older
 * than a day - so a row nobody actually pays is asked about again instead of going quiet.
 *
 * The note is required. A declaration with no sentence is a click, and the sentence is the
 * only record of what a person checked before a payout was declared not to have happened.
 */
export const declarePayoutNotRecorded = async (req: Request, res: Response) => {
  try {
    const adminId = String((req as any).user?.id);
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
    // The same rule the panel enables the button with, from one module: the refusal asks for a
    // sentence, and this is what a sentence means here. Three characters was the client's gate and
    // this check copied it, so "ok." recorded a declaration nobody could act on.
    if (!payoutNoteIsASentence(note)) {
      return sendApiError(res, 400, PAYOUT_NOTE_TOO_SHORT);
    }
    const orderCase = await prisma.order_cases.findUnique({ where: { id: String(req.params.id) } });
    if (!orderCase) return sendApiError(res, 404, "That case does not exist.");
    const now = new Date();
    // The claim is the mark itself: a case that was settled, reopened or already declared
    // between the admin's read and this write matches nothing, and the admin is told to
    // reload rather than being shown a success for a row somebody else has since answered.
    const written = await prisma.order_cases.updateMany({
      where: {
        id: orderCase.id,
        status: "decided",
        refundStatus: "manual_pending",
        handPayoutOverdueAt: { isSet: true, not: null },
      },
      data: {
        handPayoutOverdueAt: null,
        handPayoutUnrecordedDeclaredAt: now,
        handPayoutUnrecordedDeclaredBy: adminId,
        handPayoutUnrecordedNote: note,
      },
    });
    if (written?.count !== 1) {
      return sendApiError(
        res,
        409,
        "This case is not waiting on an unrecorded payout any more: it was settled, reopened or already declared. Reload the row before doing anything else.",
      );
    }
    return res.status(200).json({ declared: true, declaredAt: now.toISOString() });
  } catch (error: any) {
    console.error("declare payout not recorded failed", error);
    return sendApiError(res, 500, "The declaration could not be recorded. Nothing more was written; reload and try again.");
  }
};

/**
 * An admin settled an unattributed refund by hand and clears the mark.
 *
 * A partial refund on a payment that covers several orders moves money nothing
 * can tie to an order, so the webhook marks the payment's orders and every case
 * on them refuses to refund on top. Only a person can say where the money went.
 * The amount is required because clearing the mark alone would put the order back
 * to "nothing refunded" and let the next decision pay the whole total again.
 *
 * The amount is what to ADD: refundedMinor is a running total of everything that
 * has gone back on this order, from case decisions, the webhook and earlier
 * clears. Assigning it would erase the earlier refunds and raise the cap by their
 * sum, which pays the buyer more than the order was worth.
 */
export const clearUnattributedRefund = async (req: Request, res: Response) => {
  try {
    const adminId = String((req as any).user?.id);
    const orderCase = await prisma.order_cases.findUnique({ where: { id: String(req.params.id) } });
    if (!orderCase) return sendApiError(res, 404, "That case does not exist.");

    const rawAmount = req.body?.amountMinor;
    const amountMinor = Number(rawAmount);
    if (
      rawAmount === undefined ||
      rawAmount === null ||
      !Number.isInteger(amountMinor) ||
      amountMinor < 0
    ) {
      return sendApiError(
        res,
        400,
        "Say how much of the refund belongs to this order, in piastres, to add to what is already recorded. Use 0 if none of it did."
      );
    }

    const order = await prisma.orders.findUnique({ where: { id: orderCase.orderId } });
    if (!order) return sendApiError(res, 404, "The order this case is about no longer exists.");
    // The mark is a fact about the payment, so the fast path accepts either: the payment row the
    // webhook stamps now, or an order row that still carries the column during the migration. A
    // route that only looked at the order would refuse to clear a drift the hold is enforcing, and
    // the case would stay on hold with no route able to release it.
    const driftOnPayment = order.paymentIntentId
      ? await prisma.payment_drifts.findUnique({ where: { paymentIntentId: order.paymentIntentId } })
      : null;
    const paymentDrifted = Boolean(driftOnPayment && !driftOnPayment.clearedAt);
    if (!order.refundUnattributedAt && !paymentDrifted) {
      return sendApiError(res, 409, "This order's payment is not marked as having an unattributed refund.");
    }

    // What the order still owes, when the person clearing the mark is also the person who can say it.
    // Optional: absent leaves this route's answer and its writes exactly as they were, which is what
    // every caller before this field sends.
    const rawOwed = (req.body as any)?.refundOwedMinor;
    const owesFigure = rawOwed !== undefined && rawOwed !== null && String(rawOwed).trim() !== "";
    let owedMinor: number | null = null;
    if (owesFigure) {
      const text = typeof rawOwed === "number" ? String(rawOwed) : String(rawOwed).trim();
      if (!/^\d+$/.test(text) || Number(text) <= 0) {
        return sendApiError(
          res,
          400,
          "The amount still owed has to be a positive whole number of piastres. Nothing was cleared, so try again with the figure or leave it out.",
        );
      }
      owedMinor = Number(text);
      // Bounded by what the order can still owe once this clear is recorded: its total less what has
      // gone back, this amount included. Refused rather than clamped - a clamped figure is a number
      // nobody typed, on the column that decides what a later payout may pay.
      //
      // The bound is only a bound when the total can be priced. `Math.max(0, NaN - x)` is NaN, and
      // `owedMinor > NaN` is false, so an unpriceable total does not make this cap refuse - it makes
      // it pass every figure through and clear the row. Refused instead, before the comparison, and
      // the row keeps its mark so the person can price it and try again.
      const totalMinor = orderTotalMinor(order.total);
      if (!Number.isFinite(totalMinor)) {
        return sendApiError(
          res,
          409,
          "This order's total cannot be priced, so there is no limit on what it can still owe and the figure cannot be checked. Nothing was cleared. Price the order from the payment record and try again.",
        );
      }
      const leftMinor = Math.max(
        0,
        totalMinor - (Math.max(0, Math.round(Number(order.refundedMinor ?? 0))) + amountMinor),
      );
      if (owedMinor > leftMinor) {
        return sendApiError(
          res,
          400,
          `That is more than this order can still owe. It has ${formatEgp(leftMinor / 100)} left to refund once this clear is recorded, out of ${formatEgp(totalMinor / 100)}. Nothing was cleared.`,
        );
      }
    }

    const now = new Date();

    // The marker this cap is measured from, read inside the transaction that writes it. A base from
    // the route's earlier read is a second instant: a settlement landing in between leaves the cap
    // priced on one figure and the base recording another, and the reader then overstates what is
    // owed by exactly that settlement (row 1300). Set by the precondition below, on every attempt.
    let settledBaseMinor: number | null = null;
    // The identity this clear counts, named the way the marker's id list records money.
    //
    // Not the payment: one payment's drift is not one attribution by design. The amount is what to
    // add and `refundedMinor` is a running total of everything that has gone back on this order, so a
    // person can attribute a slice now and the rest later - and a second refund on one payment is
    // reachable, because the webhook's drift upsert refreshes the payment's single row and re-marks
    // every live order on it. Keying by the payment would refuse that second round outright.
    //
    // The drift event is the grain that fits: `refundUnattributedAt` is set by each drift and cleared
    // by each clear, so a second submit of one decision carries the same stamp and the next round
    // carries a new one. Where the order's mark has already been cleared in this transaction the
    // payment row's own `stampedAt` answers the same question. Two drift events inside one millisecond
    // would collide, which is the resolution the event writer's `lastEventAt` pin already lives with.
    let driftIdentity: string | null = null;
    // The provider's own name for the refund this clear attributes, when the drift row names exactly
    // one the order does not already account for. Set in the transaction's precondition, beside the
    // episode key - beside it and not in it, because the key identifies the money and this identifies
    // the refund: putting the id in the key would make a restated drift look like a new episode.
    let attributedRefundId: string | null = null;

    // The drift row as the transaction read it, so the audit line can name the payment and the two
    // figures the webhook stamped rather than describing them.
    let driftFigures: { providerMinor: number | null; recordedMinor: number | null } | null = null;

    // refundedMinor is a running total that case decisions write too, so the add,
    // the cap check against the fresh value, the guarded increment and the retry
    // all live in one helper. This endpoint only says what the clear means.
    const outcome = await withRefundedMinor({
      orderId: order.id,
      amountMinor,
      orderTotalMinor: orderTotalMinor(order.total),
      // The mark is read again inside the transaction, because the read above is
      // only a fast path: two concurrent clears both pass it, and without this the
      // second would add its amount and write its own event on a mark the first had
      // already cleared.
      precondition: async (tx: Prisma.TransactionClient) => {
        const fresh = await tx.orders.findUnique({
          where: { id: order.id },
          // The settled ids ride this read because the marker counts money by identity: a payment
          // this order's marker already counts must not be counted again, however the figure looks.
          select: {
            refundUnattributedAt: true,
            refundSettledMinor: true,
            refundAttributedDriftKeys: true,
            // Read only for the keys a row already holds there. Before this column existed the drift
            // key rode the settled ids list, so an order attributed before the deploy holds its
            // episode in this field and in nothing else.
            refundSettledIds: true,
            // The provider ids this order already accounts for, so the refund this clear records is one
            // the order does not already name. Both lists and the movements: a movement carries the id
            // it was counted under, the settled list is the ids a raise recorded, and the failed list
            // names the refunds the provider killed - money that never moved is not money to attribute.
            refundSettledMovements: true,
            refundFailedIds: true,
          },
        });
        // Read inside the transaction for the same reason the order is: two concurrent clears both
        // pass the route's read, and the second must find the payment already cleared rather than
        // add its amount to a drift somebody else answered.
        const freshDrift = order.paymentIntentId
          ? await tx.payment_drifts.findUnique({
              where: { paymentIntentId: order.paymentIntentId },
              // `providerMinor` is the cumulative the identity is keyed on, and `refundIds` is the
              // provider's own name for the refunds that cumulative is the sum of.
              select: { clearedAt: true, providerMinor: true, recordedMinor: true, refundIds: true },
            })
          : null;
        driftFigures = freshDrift ?? null;
        // The refund this clear is attributing, when the payment row names exactly one this order does
        // not already account for.
        //
        // This is the identity the movement below was missing. The drift row used to carry the payment
        // and the two figures and no name for the money, so the movement recorded here had a null
        // refund id - and an amount cannot be matched by a failure of the wrong refund, nor told apart
        // from a second refund of the same figure. Now the row names the refunds and the movement
        // carries the one that is left.
        //
        // One, not "the best looking one": two refunds of the same amount on one payment are ordinary,
        // and a clear that picked between them would name a refund nobody chose. Zero or several leaves
        // the movement id-less, exactly as it was before this cut - the release then falls back to the
        // payment and the amount, and refuses when that is ambiguous. The ids already on this order are
        // excluded so a second clear for the same payment names the second refund rather than the one
        // the first clear already took.
        {
          const driftRefundIds: string[] = Array.isArray((freshDrift as any)?.refundIds)
            ? (freshDrift as any).refundIds
            : [];
          const alreadyNamed = new Set<string>([
            ...(Array.isArray((fresh as any)?.refundSettledIds) ? (fresh as any).refundSettledIds : []),
            ...(Array.isArray((fresh as any)?.refundFailedIds) ? (fresh as any).refundFailedIds : []),
            ...(Array.isArray((fresh as any)?.refundSettledMovements)
              ? ((fresh as any).refundSettledMovements as any[])
                  .map((entry) => (typeof entry?.refundId === "string" ? entry.refundId : null))
                  .filter((id): id is string => Boolean(id))
              : []),
          ]);
          const unattributed = driftRefundIds.filter((id) => !alreadyNamed.has(id));
          attributedRefundId = unattributed.length === 1 ? unattributed[0] : null;
        }
        // The identity is the money: the payment and the cumulative provider figure the drift row
        // carries. A retry of the same event restates the same cumulative, so the key matches and the
        // retry is refused; a second, different refund moves the cumulative, so the key differs and
        // the episode is admitted. Neither a stamp nor the order's own mark can do this - the drift
        // upsert refreshes the row on every drift event and clears `clearedAt` in the same
        // transaction, so a retried event re-stamps and would key differently, admitting the retry.
        const providerMinor = (freshDrift as any)?.providerMinor;
        driftIdentity =
          order.paymentIntentId && providerMinor !== null && providerMinor !== undefined
            ? `drift:${order.paymentIntentId}:${Math.round(Number(providerMinor))}`
            : null;
        const stillDrifted = Boolean(freshDrift && !freshDrift.clearedAt);
        if (!fresh?.refundUnattributedAt && !stillDrifted) {
          return {
            reason: "not_marked",
            message: "This order's payment is not marked as having an unattributed refund.",
          };
        }
        // The identity this clear would count, and the refusal when the marker already counts it.
        //
        // This is the bound the amount cannot give: a marker at 400.00 on a 300.00 order is either
        // money that moved twice or the same money counted twice, and only the identity tells them
        // apart. The identity here is the payment whose unattributed refund this clear attributes -
        // it is what the drift row is keyed by, and the same payment cannot have its refund
        // attributed to the same order twice. Refusing rather than adding is what keeps the marker a
        // record of money that moved instead of a running total of what people believed.
        //
        // The guard reads BOTH lists and the write below pushes to ONE. `refundAttributedDriftKeys` is
        // where an episode goes from this deploy on; `refundSettledIds` is read only for the keys a
        // row already holds there, because before this column existed the drift key rode that list.
        // Reading the new list alone would start every pre-deploy row empty, and a restated drift
        // re-marks the orders and clears the drift row's clearedAt in the same transaction - so the
        // episode would look new and the same money would be counted twice. The old half of this read
        // can be dropped once no row holds a drift key only there, or once a backfill has moved them.
        if (driftIdentity) {
          const attributed: string[] = Array.isArray((fresh as any)?.refundAttributedDriftKeys)
            ? (fresh as any).refundAttributedDriftKeys
            : [];
          const legacySettled: string[] = Array.isArray((fresh as any)?.refundSettledIds)
            ? (fresh as any).refundSettledIds
            : [];
          const counted: string[] = [...attributed, ...legacySettled];
          if (counted.includes(driftIdentity)) {
            return {
              reason: "already_counted",
              message:
                "This payment's refund is already counted in this order's settled refunds, so attributing it again would count the same money twice. Nothing was cleared.",
            };
          }
        }
        settledBaseMinor = Math.max(0, Math.round(Number((fresh as any)?.refundSettledMinor ?? 0)));
        return null;
      },
      write: async (tx: Prisma.TransactionClient, refundedTotal: number) => {
        // Read inside the transaction and returned to the caller, so the line the route logs after
        // the commit names what this clear actually did rather than what an attempt intended.
        let siblingStampsCleared = 0;
        const event = await tx.case_events.create({
          data: {
            caseId: orderCase.id,
            at: now,
            actorType: "admin",
            actorId: adminId,
            kind: "refund_attributed",
            amountMinor,
            // The figure, as data and not only as prose. A reader asking "who changed what this
            // order owes" gets the sets and the clears from one query only if the figure is a
            // field: the note below is for a person, and a figure that lives only in a sentence
            // is a figure nothing can audit but a human reading a timeline. `from` is null here
            // because this route sets a figure where the row recorded none - the mark it clears
            // is not a figure - and the clear route writes the other direction.
            ...(owedMinor !== null
              ? { metadata: { refundOwedMinor: { from: null, to: owedMinor } } }
              : {}),
            // A clear that attributes nothing says so in words instead of printing a zero as if it
            // were a figure: "0.00 EGP of it is added" reads on a case timeline as a fact about the
            // money, and on the row this route is reached from it is the whole of the effect. The
            // figure a person recorded rides in the same note, so the timeline carries what the
            // order still owes beside what the clear changed.
            note:
              (amountMinor > 0
                ? `An unattributed refund was settled by hand: ${(amountMinor / 100).toFixed(2)} EGP of it is added to this order's refunded total, which is now ${(refundedTotal / 100).toFixed(2)} EGP.`
                : "The unattributed mark was cleared, and none of the refund was attributed to this order.") +
              (owedMinor !== null
                ? ` This order still owes ${formatEgp(owedMinor / 100)}, which is recorded on it by this clear.`
                : "") +
              (order.paymentIntentId
                ? ` The unattributed refund is a fact about payment ${order.paymentIntentId}` +
                  (driftFigures
                    ? `, stamped with ${((driftFigures.providerMinor ?? 0) / 100).toFixed(2)} EGP returned by the provider against ${((driftFigures.recordedMinor ?? 0) / 100).toFixed(2)} EGP recorded on the orders; that drift is cleared by this.`
                    : `; that drift is cleared by this.`)
                : ""),
          },
        });
        // The mark is cleared in the same transaction that records the amount, so
        // an order can never be unmarked without its refund being on the books.
        // The count is what makes that true rather than a claim about it: the where
        // is a bare id with no state guard, so nothing else in the write would
        // notice a miss. A miss committed here would leave the amount on the books
        // with the mark still on the order - the queue state this endpoint exists
        // to end - and the next admin to clear it would count the same refund
        // twice. The guards above read their counts for the same reason.
        const cleared = await tx.orders.updateMany({
          where: {
            id: order.id,
            // Pinned to the figure the figure's bound was priced from, so a decision that moves the
            // committed total between the route's read and this commit refuses the clear instead of
            // recording a cap against a remainder that is no longer there. When this clear adds
            // money the row is at the figure the add left - the same one the promotion below pins;
            // when it adds nothing the row is still at the figure the route read.
            ...(amountMinor > 0
              ? sameNumberAsRead("refundedMinor", refundedTotal)
              : sameNumberAsRead("refundedMinor", order.refundedMinor)),
          },
          // The figure the person recorded, in the same write that ends the state: one operation,
          // so a row cannot end up cleared with no amount or priced with the stamp still on it.
          data: {
            refundUnattributedAt: null,
            // The cap and the marker it is measured from land together, or a later settlement is
            // counted against an obligation older than the one this figure was priced for.
            ...(owedMinor !== null
              ? { refundOwedMinor: owedMinor, refundOwedSource: "person", refundSettledBaseMinor: settledBaseMinor }
              : {}),
            updatedAt: now,
          },
        });
        if (cleared?.count !== 1) {
          throw Object.assign(
            new Error(`order ${order.id} moved before its unattributed mark could be cleared`),
            { code: "CASE_ORDER_GONE" },
          );
        }
        // The cap this clear records used to be a column and nothing else, so a surface reading the
        // fold reported no obligation on a row that carries one - the last site the row
        // `todo-01M9Q3E6YMR54D6K7J7W9VFC15` names, after four other doors taught `refund_committed`
        // to speak (orders.ts:10491, case-decision.ts:2612, :3114 and :3456).
        //
        // A total, because the log carries totals: `committedMinor` is the sum of these amounts less
        // what was released, and the figure a person types is a remainder - what the order still owes
        // once this clear is recorded. So the amount is that remainder plus what has already gone
        // back, which makes `committedMinor - refundedMinor` equal the cap exactly. Appending the cap
        // alone would state a commitment smaller than the money and drive that difference negative by
        // the settled total, which is worse than the gap this closes.
        if (owedMinor !== null) {
          const committedInLog = await recordOrderEventOnly(tx, {
            orderId: order.id,
            kind: "refund_committed",
            actorType: "admin",
            actorId: adminId ?? null,
            // A person can clear the same order more than once, so the key names this clear rather
            // than the order: a second clear is a second commitment, not a duplicate of the first.
            discriminator: `person_cap:${order.id}:${now.toISOString()}`,
            at: now,
            // `manual`: the money is owed by a person, which is the window the buyer's own sentence
            // reads. The case is named so the commitment can be traced to the door that recorded it.
            //
            // The figure is a MOVEMENT, not a total: the fold adds each of these to a running
            // `committedMinor` and subtracts releases from it. It stands at the row's pre-clear
            // `refundedMinor` (`case-reopen-refund-capacity.spec.ts` pins that equality), and the
            // column rises by `amountMinor` in this same write. So the amount that leaves
            // `committedMinor - refundedMinor` equal to the cap is `owedMinor + amountMinor`: the
            // cap, plus the money this clear itself put on the books. A total
            // (`owedMinor + refundedTotal`) overshoots by the pre-clear settled figure, and the cap
            // alone leaves this clear's own movement uncovered.
            data: { amountMinor: owedMinor + amountMinor, window: "manual", caseId: orderCase.id },
          });
          // Read, not only awaited. `count: 0` with a `seq` is a redelivery, which appends nothing on
          // purpose; `count: 0` with `seq: null` is the row moving under this transaction, and that
          // one rolls the clear back rather than committing an obligation whose record is missing.
          if (committedInLog.count !== 1 && committedInLog.seq === null) {
            throw new Error(
              `order ${order.id}: the cap was written, but its log entry matched no row, so nothing is committed - a cap the fold cannot see is money nobody is told the shop owes`,
            );
          }
        }
        // The clear carries an event of its own, in the same transaction as the clear: the mark had
        // two states and neither was in the log, so a projection could say a row was marked and
        // never that it stopped being marked. The event's instant is the write's own `now`, which is
        // the moment the mark came off.
        await recordOrderEventOnly(tx, {
          orderId: order.id,
          kind: "refund_attributed",
          actorType: "admin",
          actorId: adminId ?? null,
          // The order, the instant and the person: a mark can be set and cleared more than once, so
          // the key names this clear rather than the order's single transition.
          discriminator: `attributed-clear:${order.id}:${now.toISOString()}`,
          at: now,
          data: null,
        });
        // The payment row is cleared in the same transaction as the order's mark and the figure, so
        // the hold and the amount on the books cannot disagree: a committed clear leaves neither
        // the order column nor the payment row holding the case, and a rolled-back one leaves both.
        if (order.paymentIntentId) {
          const driftCleared = await tx.payment_drifts.updateMany({
            // The two-arm form, because a drift stamped by the webhook has no clearedAt at all.
            where: { paymentIntentId: order.paymentIntentId, ...unclearedDriftWhere() },
            data: { clearedAt: now, clearedBy: adminId },
          });
          // The count is read for the same reason the order clear's is: a miss here leaves the
          // payment drifted while the order's mark is gone, and the only thing stopping a second
          // clear is the order's own compare-and-set. The transaction is what makes a miss a
          // rollback rather than a silently half-cleared payment.
          if (driftCleared?.count !== 1) {
            throw Object.assign(
              new Error(`payment ${order.paymentIntentId} moved before its drift could be cleared`),
              { code: "CASE_ORDER_GONE" },
            );
          }
          // The order column is a copy of the payment's fact (`packages/utils/payment-drift.ts`), and
          // this route is the writer that ends that fact: the payment row above is cleared, so every
          // copy on its other orders is stale the moment this transaction commits. Stale copies are
          // not harmless. `case-decision.ts:1159` and the hand-payout route at `orders.ts:8727` both
          // refuse a payout while the column is set, before either asks the payment, so a copy left
          // behind keeps refusing a sibling's payout on a payment that reads cleared, and
          // `product-line-totals.ts:216` keeps counting that order as touched. The stamp's own writer
          // fans out to every live order on the payment (`orders.ts:3841`), which is why the copies
          // exist and why clearing the one order a person named is not the end of them.
          //
          // Only the flag goes. The figure this clear recorded stays on the one order the person
          // named: the amount is what they asserted about that order, and fanning it out would be a
          // different claim - it would put the same money on several orders' refunded totals.
          //
          // The count is read and reported, not asserted. How many orders a payment carries is not
          // fixed and the ordinary payment has one, so a zero here is the normal case rather than a
          // miss; the miss that has to roll this transaction back is the order this route clears, and
          // `cleared` above is that guard.
          const siblingStamps = await tx.orders.updateMany({
            where: {
              paymentIntentId: order.paymentIntentId,
              // The writer's own filter (`orders.ts:3841`), including this conjunct. It is
              // unreachable for the same reason it is there: the only writer that soft-deletes an
              // order clears its payment reference first, so a deleted row cannot be found by the
              // payment. It stays so a writer that does not exist yet cannot leave a copy behind.
              isDeleted: false,
              // `not: null`, not `isSet` - the clear writes an explicit null, and `isSet` matches it,
              // so a payment this route had already cleared would report every order on it as a
              // sibling still to clear (product-line-totals.ts:212-215, same correction, same reason).
              refundUnattributedAt: { not: null },
            },
            // `updatedAt` moves with the flag, as it does on the write that set it: the row changed.
            data: { refundUnattributedAt: null, updatedAt: now },
          });
          siblingStampsCleared = siblingStamps?.count ?? 0;
        }
        // The marker, and the status when the clear reaches the total. This route was the
        // only writer that recorded money and left the refund status untouched as well as
        // the marker, and that pair is what made the row priceable: the four provider-close
        // sites that write money without a marker (orders.ts:1224, :1273, :1382 and
        // shared.ts:454) write the status in the same statement, and where it says
        // "refunded" with no marker caseHandRefundPrice already refuses the row as
        // unprovable (order-status.ts:404-418) rather than pricing it. A row this route
        // left alone had neither field moved: it still said "manual_pending", so the payout
        // priced the whole decision as owed off a marker that never counted the money that
        // went back. The marker is the only column a later hand payout is priced from
        // (caseHandRefundPrice reads refundSettledMinor against the decision), so the lie
        // was born here and every downstream consequence is its effect.
        //
        // Read inside the transaction: the marker and the status are what the write below
        // is guarded on, and the route's own read above happened before the add.
        const freshRow = await tx.orders.findUnique({
          where: { id: order.id },
          select: { refundedMinor: true, refundStatus: true, refundSettledMinor: true },
        });
        if (amountMinor > 0) {
          // Its own guarded update, so recordRefundedMinor stays the only writer of
          // refundedMinor and this stays the one place that raises the marker without
          // moving money through that builder. The guard is the figure this transaction
          // just wrote: a row that moved since the add is not the row this clear is about.
          // No cap at the order's total, on purpose. The marker records money that actually moved,
          // and money that moved can exceed what the order was worth - the provider can return more
          // than the charge, and `recordRefundedMinor` already allows that and reports it as
          // `overTotal`. A cap here would record less than moved, which is an understatement of a
          // true fact; an over-counted marker is caught where it matters, because
          // `caseHandRefundPrice` prices it as `covered` and the settle route refuses
          // `reservation_not_attributable` - the money has already gone back, so there is nothing
          // left to pay by hand.
          // The figure the marker write leaves, from the builder rather than a re-read: the claim
          // below names what this write left, and a re-read answers what the row holds at that
          // moment, which is the same number unless another writer moved the marker in between - and
          // the write's guard pins `refundedMinor`, not the marker, so that interleaving is not
          // excluded. `full` stays a statement about the row and keeps its re-read.
          const settledMarkerWrite = settledMarkerFor({
            currentMarker: freshRow?.refundSettledMinor ?? null,
            statusBefore: freshRow?.refundStatus ?? null,
            amountMovedMinor: amountMinor,
            committedTotalAfterMinor: refundedTotal,
            now,
            // No refund id here: this marker write is about the figure. The money's own name rides
            // the movement pushed below, off the drift row's `refundIds` - the payment row now carries
            // the provider's refunds the drift is the sum of, so a clear can record which one it
            // attributed instead of recording an amount and nothing else.
          });
          const marked = await tx.orders.updateMany({
            where: {
              id: order.id,
              refundedMinor: refundedTotal,
              // The marker this write raises was read a step earlier, and the figure written here was
              // computed from that reading. A clear that lands in between raises the marker alone, and
              // this write would then replace it with a figure below what actually moved. The marker
              // is the column `caseHandRefundPrice` prices a later hand payout from, so an undercounted
              // one reads as "still owed" and a person pays out money that already settled: the failure
              // direction here is a second payout, not a refusal. Pinned to the figure the transaction
              // read, so the write is refused instead.
              AND: [
                sameNumberAsRead("refundSettledMinor", freshRow?.refundSettledMinor ?? null),
                // The status is the figure's third input, not a bystander: on a row with no marker
                // the builder starts the column at the committed total when the status says
                // "refunded" and at this write's own amount otherwise. The status is read with the
                // marker, so a write that lands after the row has moved between those two states
                // would land a figure computed against the state the row has left - and the
                // undercounted direction is the one that pays, because a marker below what moved
                // reads as "still owed" and a person pays a decision that already settled. Pinned
                // to the value this transaction read, so that write is refused instead.
                sameOptionalValueAsRead("refundStatus", freshRow?.refundStatus ?? null),
              ],
            },
            data: {
              ...settledMarkerWrite.data,
              ...(settledMarkerWrite.moved
                ? {
                    refundSettledMovements: {
                      push: [
                        settledRefundMovement({
                          // The provider's name for this money, when the payment row names exactly one
                          // refund this order does not already account for. A failure of that refund
                          // then releases this entry by its own id, rather than by an amount two
                          // refunds can share; when the row cannot say which, the entry stays id-less
                          // and the release falls back to the payment and the amount.
                          refundId: attributedRefundId,
                          amountMinor,
                          landedMinor: settledMarkerWrite.settledMinor,
                          // The payment, so a failure can be checked against it either way: with no id
                          // the amount alone cannot separate two refunds of one figure.
                          paymentIntentId: order.paymentIntentId ?? null,
                          // The episode this money counts, on the entry that counts it, so a release
                          // of this movement can drop the identity with the figure it named. Without
                          // it the key outlives the money and every later clear of the same episode
                          // is refused as already counted, for ever.
                          driftKey: driftIdentity,
                        }),
                      ],
                    },
                  }
                : {}),
              // The episode rides the same write as the figure, so a row that counted this money
              // and a row that recorded which episode it counted cannot disagree.
              ...(driftIdentity && settledMarkerWrite.moved
                ? { refundAttributedDriftKeys: { push: [driftIdentity] } }
                : {}),
            },
          });
          if (marked?.count !== 1) {
            throw Object.assign(
              new Error(`order ${order.id} moved before its settled marker could be raised`),
              { code: "CASE_ORDER_GONE" },
            );
          }
          // The order's own log gets the fact, in the same transaction as the marker and the add.
          // Until row 1985 this route attributed money on the case's stream alone, so the buyer's
          // page - which folds the order's log for its money line - read the refund as pending over
          // money the provider had sent back and a person had attributed.
          //
          // The amount is the attributed money, and `full` comes from the marker this write lands
          // on, read back from the row, not from the committed column: the two answer different
          // questions here, because the add moves `refundedMinor` by the reservation delta while
          // this raises the marker by the whole attributed amount. `full` false beside a committed
          // figure at the total is the correct pair, not a disagreement.
          //
          // Known edge, stated rather than guarded: the marker rises by the full attributed amount,
          // so a row that already carried part of this same money in its marker ends above the
          // money that moved. A refusal on "marker above the order's total" would refuse legitimate
          // rows - a case decision writes what the provider actually paid, which can exceed the
          // order's charge - so this records the marker's own movement and leaves the attribution's
          // money question where it belongs.
          const markerRow = await tx.orders.findUnique({
            where: { id: order.id },
            select: { refundSettledMinor: true },
          });
          const markerAfterMinor = Math.max(0, Math.round(Number(markerRow?.refundSettledMinor ?? 0)));
          const attributedInOrderLog = await recordOrderEventIn(
            tx,
            {
              orderId: order.id,
              kind: "refund_settled",
              actorType: "admin",
              actorId: adminId ?? null,
              // The case's own identity for this attribution, so it cannot collide with the
              // decision's, the settle's, the sweep's or the provider path's events.
              discriminator: `case-attributed:${orderCase.id}:${amountMinor}`,
              at: now,
              data: {
                // The attributed money, which is what the marker above moved: the event states
                // money that moved, and on a row whose marker already carried part of this money it
                // is still the money this attribution accounts for. The committed column can move
                // by less - it is the column the add writes - and the two answer different questions.
                amountMinor,
                full: orderTotalMinor(order.total) > 0 && markerAfterMinor >= orderTotalMinor(order.total),
                // A case is what this money was attributed to, and the case stream records the same
                // attribution in the same transaction.
                caseId: orderCase.id,
                // The provider's own name for the money this event records: the same value the
                // movement above carries, so the order's log and the marker cannot disagree about
                // which refund an attribution was.
                //
                // This field carries one kind of value and only one - the provider's refund id when a
                // single refund carries this money, and null when none does or when the row cannot say
                // which. `attributedRefundId` is null on a tie for exactly that reason: two refunds are
                // not one identity, and the sibling writers of this event shape
                // (`order-refund-record.ts`, `settle-pending-refund.ts`) write the same expression,
                // `ids.length === 1 ? ids[0] : null`. A null here whatever the row named is what made
                // the clear the one path where an amount-keyed fallback could be reintroduced.
                refundKey: attributedRefundId,
              },
            },
            {
              // The row this event describes, as the add and the marker write left it: the committed
              // figure the add wrote and the marker this route just raised.
              where: { id: order.id, refundedMinor: refundedTotal, refundSettledMinor: settledMarkerWrite.settledMinor },
              data: {},
            },
          );
          if (attributedInOrderLog.count !== 1) {
            // The writer answers `count: 0` for two different states, and the count cannot tell them
            // apart: a dedupe hit returns the seq of the event that already records this money, and a
            // claim miss returns none. So the seq is the discriminator, and the two read differently
            // because they are different facts - the earlier clear wrote the money and the row on
            // screen is right, against the row having moved under this request.
            if (attributedInOrderLog.seq !== null) {
              throw Object.assign(
                new Error(`order ${order.id} already records this refund in its log`),
                { code: "CASE_REFUND_ALREADY_RECORDED" },
              );
            }
            throw Object.assign(
              new Error(`order ${order.id} could not take the record of the refund it was attributed`),
              { code: "CASE_ORDER_GONE" },
            );
          }
          // A clear that brings the committed figure to the order's total has refunded
          // the order in full, and a row that says nothing there is the shape a buyer
          // reads as Paid with all their money back. Promoted under a state guard, so a
          // row a case, a dispute or the refund path already owns is left to them: a miss
          // here is that guard working, not a fault.
          //
          // The guard is refundStatusPromotion's: the shared REFUND_DECIDED_STATES list, not the
          // three values the webhook's own promotion names. The two are not the same question: the
          // webhook's promotion fires on the event that settled the refund the row was
          // waiting for, so overwriting "pending" there is the event closing its own
          // loop. This route attributes money that arrived outside the row's own refund,
          // so a row whose refund is still queued is still live money - flipping it to
          // "refunded" takes it out of the expiry sweep and nobody is told. A queued
          // refund that stops being swept is money that stops moving.
          //
          // Only the status and the reservation fields are written, not refundRecord's
          // own refundedMinor assignment: this route must never move a figure it has
          // just guarded on.
          // The conjunct the decision's own promotion has always carried, and this one did
          // not. A total of zero is an unknown price rather than a free order, and
          // `refundedTotal >= orderTotalMinor(total)` is true for every figure against it, so
          // promoting there would claim the refund is complete when nothing established what
          // complete was.
          //
          // It changes nothing on this route today, and that is worth saying rather than
          // implying: recordRefundedMinor refuses a zero-total row at the cap before this line
          // is reached, and the block is inside `amountMinor > 0`, so no reachable call gets
          // here with a total of zero. It is here so the two promotions answer the same two
          // figures, and so a loosened cap cannot turn an unknown price into a finished
          // refund. The case below pins the refusal that makes it unreachable rather than the
          // line itself, because a case for an unreachable line proves nothing.
          if (orderTotalMinor(order.total) > 0 && refundedTotal >= orderTotalMinor(order.total)) {
            // Neither descriptor is passed `moneyMoved`, and that is load-bearing here: this route
            // records money that has ALREADY left the provider, so the record's cap arm runs and
            // the "reached the total" condition around this block is a backstop rather than a live
            // gate - withRefundedMinor has already refused a zero-total row before this line. If
            // this route ever starts passing moneyMoved: true for a different reason, the cap is
            // bypassed entirely (order-refund-record.ts: `if (!input.moneyMoved)` is the whole of
            // it) and the condition above becomes the only thing between a zero-total row and a
            // refund. Whoever adds that flag is reading this line, which is why the warning is
            // here and not in the register.
            //
            // The status is taken from the promotion and the cleared fields from the record, which
            // is two answers to one question in one write. They agree because both are functions
            // of this route's own outcome; tests/unit/clear-route-status-agreement.spec.ts drives
            // both from one input so a future change to either descriptor reds instead of landing
            // a row whose status and fields describe different refunds.
            const promotion = refundRecord(true);
            const statusPromotion = refundStatusPromotion({
              orderId: order.id,
              refundedTotalMinor: refundedTotal,
            });
            // The status is named rather than spread, and that is deliberate: a spread status
            // is a non-write to the one-writer census and an unprovable pair to the count
            // guard, so the write would be guarded by neither. The value still comes from the
            // descriptor, so the rule that decides it stays in one place; only the field name
            // is spelled here, where the guards can read it.
            await tx.orders.updateMany({
              where: statusPromotion.where,
              data: {
                refundStatus: statusPromotion.data.refundStatus,
                refundOwedMinor: promotion.refundOwedMinor ?? null,
                refundSettledBaseMinor: promotion.refundSettledBaseMinor ?? null,
                refundNote: promotion.refundNote ?? null,
                updatedAt: now,
              },
            });
          }
          // The shop's side of the same money. This route paid the buyer back and wrote
          // nothing on the seller's ledger, so the order's entry never carried the debit:
          // reversedMinor and grossEarnedMinor disagreed with the money that moved, and a
          // hand payout could be priced off an order whose refund the shop was never
          // charged for. The reversal is sized from sellerEarningMinorOf - net of
          // commission - exactly as the other settle paths size it: the seller gives back
          // their net share and the platform absorbs the commission on a refund it made. A
          // tenth site that clawed the commission back would make a seller's balance depend
          // on which path a refund took; if commission is ever to be recovered it is one
          // policy change across all of them, with one argument.
          //
          // `refundSettled: true` is honest here rather than a shortcut past the writer's
          // gate. The money did settle at the provider - an admin settled it by hand and is
          // telling this order what share of it was its own - so the row is not pending, and
          // the flag is what makes the writer read the order with the status its refund
          // earned (settledViewOf) instead of pricing a manual_pending row as still owed.
          // The key is the event this transaction just wrote, so two clears on one order
          // cannot share a reversal, and a replay of one clear writes nothing.
          await syncSellerLedgerInTransaction(order.id, tx, {
            refundSettled: true,
            refundEventId: `case-clear:${event.id}`,
          });
        }
        return { siblingStampsCleared };
      },
    });

    if (!outcome.ok) {
      if (outcome.message) return sendApiError(res, 409, outcome.message);
      return sendApiError(res, outcome.reason === "conflict" ? 409 : 400, refundedMinorRefusal(outcome));
    }
    // Reported, not answered: the response keeps the shape every caller already reads, and the count
    // of sibling stamps this clear ended goes where the other counts on this route go - a line a
    // person can find afterwards. A zero is the ordinary single-order payment and is worth printing
    // for the same reason the rest is: it tells "no siblings" from "the write was never reached".
    await logger.info(
      `Unattributed refund cleared on order ${order.id} (payment ${order.paymentIntentId ?? "none"}): ${outcome.result.siblingStampsCleared} other order stamp(s) on the payment cleared with it.`,
    );
    return res.status(200).json({
      cleared: true,
      amountMinor,
      refundedMinor: outcome.refundedTotal,
    });
  } catch (error: any) {
    // A compare-and-set miss is a conflict, not a fault. Every throw above is a write whose row
    // moved between this request's read and its commit - the mark gone, the drift cleared by
    // another run, the marker or the committed figure raised under it - and the sibling route below
    // answers the same code the same way. A 500 tells an admin this is a bug and to try again, which
    // retries the same figure against a row that has moved; a 409 tells them to reload, which is the
    // only thing that can succeed.
    // The money is already in this order's own log, so nothing moved and there is nothing to
    // reload for. The sentence is the payment arm's, in this route's words: same state, same one
    // line, and the same reason - counting it again would count the same money twice.
    if (error?.code === "CASE_REFUND_ALREADY_RECORDED") {
      return sendApiError(
        res,
        409,
        "This refund is already counted in this order's settled refunds, so clearing it again would count the same money twice. Nothing was cleared.",
      );
    }
    if (error?.code === "CASE_ORDER_GONE") {
      return sendApiError(
        res,
        409,
        "This order changed while the refund was being recorded. Nothing was written; reload and read it again.",
      );
    }
    // The message here reaches an admin's screen, and a Prisma error carries a
    // file path and a code excerpt: nothing of it is shown. The transaction did
    // not commit, so nothing was written and saying so is safe.
    console.error("clear-unattributed failed", error);
    return sendApiError(res, 500, "Could not clear the refund mark. Nothing was saved, so try again.");
  }
};

/**
 * A person clears the figure an order still owes.
 *
 * The figure is written by the unattributed clear above, in the same write that takes the mark
 * off the order, and until this route existed nothing could take it back off: the only writer
 * needs the mark, and the mark is gone the moment a figure is recorded. A figure put on the
 * wrong order therefore stayed on it, and the only correction the console offered was a refund
 * decision carrying an amount - a statement that money moves, not that a number is wrong.
 *
 * Why the clear is conditional rather than always available, which is the whole of this route's
 * design: the cap is what the queue and the seller's card price from, and an absent cap is not
 * silence. `refundStillOwedMinor` reads a row that has no cap and a refund status as the order's
 * own arithmetic - the total less what has settled - so clearing the figure on a live row
 * replaces a wrong recorded figure with a claim for the whole remaining total, which is a bigger
 * falsehood than the one being removed. So this route asks that function what the row would say
 * with the cap absent, and refuses while the answer is a positive figure: there the figure is
 * load-bearing, and what has to be dealt with is the decision behind it, not the number.
 *
 * What it writes, and the one thing it does not: the cap and the base go together, because a base
 * that outlives its cap prices the next cap against an obligation no longer on the row (row 1300).
 * `refundStatus` and `refundedMinor` are left exactly as they are - the status is what happened
 * and the money is what moved, and neither becomes less true because a figure was withdrawn.
 * Clearing the status would be the tempting shortcut and the worst one: `hasRefundOnRecord` reads
 * it, so an order whose money went back would read as one nothing came back on, and every path
 * that refuses a second refund would stop refusing.
 */
export const clearRefundOwed = async (req: Request, res: Response) => {
  try {
    const adminId = String((req as any).user?.id);
    const orderCase = await prisma.order_cases.findUnique({ where: { id: String(req.params.id) } });
    if (!orderCase) return sendApiError(res, 404, "That case does not exist.");

    const order = await prisma.orders.findUnique({ where: { id: orderCase.orderId } });
    if (!order) return sendApiError(res, 404, "The order this case is about no longer exists.");

    const recordedMinor =
      order.refundOwedMinor === null || order.refundOwedMinor === undefined
        ? null
        : Math.round(Number(order.refundOwedMinor));
    if (recordedMinor === null) {
      return sendApiError(res, 409, "This order records no amount owed, so there is nothing to clear.");
    }

    // What the row would claim with the cap absent, which is the state this route leaves behind.
    // The row's own function, not a second opinion about the same two numbers.
    const wouldClaimMinor = refundStillOwedMinor({
      total: order.total,
      refundStatus: order.refundStatus,
      refundOwedMinor: null,
      refundSettledMinor: order.refundSettledMinor,
      refundSettledBaseMinor: order.refundSettledBaseMinor,
      // A row a person closed on its chargeback loss owes nothing, and the row here is the whole
      // record, so the reader is given the two facts it needs to say so. Without them this asked
      // total-less-settled on a stamped row and the clear was refused with "This order's refund is
      // still live", which is false on a row the close ended.
      chargebackLossClosedAt: (order as { chargebackLossClosedAt?: Date | null }).chargebackLossClosedAt ?? null,
      chargebackLostMinor: (order as { chargebackLostMinor?: number | null }).chargebackLostMinor ?? null,
    });
    if (wouldClaimMinor > 0) {
      return sendApiError(
        res,
        409,
        `This order's refund is still live, so the ${formatEgp(recordedMinor / 100)} recorded here is what the queue prices from. With no figure the order would claim the ${formatEgp(wouldClaimMinor / 100)} it has left to refund, which is a larger figure and not a correction. Deal with the refund decision on this case - reopening it is the control when the decision itself is wrong - and the figure goes with it. Nothing was changed.`,
      );
    }

    const now = new Date();
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const updated = await tx.orders.updateMany({
        // A compare-and-set on the figure this route read. The where is the read, so a row that
        // moved between them - a settlement, a decision, a second clear - matches nothing rather
        // than having a figure cleared that nobody looked at.
        where: { id: order.id, ...sameNumberAsRead("refundOwedMinor", recordedMinor) },
        // The note goes with the figure it explains. The refunds queue prints refundNote
        // wherever it is set (RefundsTable.tsx:117-118), so a row left carrying "the refund is
        // queued" with no figure beside it prints a sentence about a refund that is no longer on
        // the row. Every note writer today sets a status or a figure in the same statement, so the
        // shape is unreachable through the writers I can see - and "unreachable through the
        // writers I can see" is not a property anyone pins, which is exactly why this nulls it.
        data: { refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null, updatedAt: now },
      });
      if (updated?.count !== 1) {
        throw Object.assign(
          new Error(`order ${order.id} moved before its owed figure could be cleared`),
          { code: "CASE_ORDER_GONE" },
        );
      }
      await tx.case_events.create({
        data: {
          caseId: orderCase.id,
          at: now,
          actorType: "admin",
          actorId: adminId,
          // The same action name the sets carry, so a reader asking who changed this figure gets
          // one series rather than two it has to know about. The direction is in the payload: a
          // set writes from null to a figure, a clear writes from the figure to null, and nothing
          // writes a figure to zero - which is the state this route exists to keep out of the log
          // as well as out of the column.
          kind: "refund_attributed",
          // Absent, not zero. The row this route serves exists because a zero on a money column is
          // a recorded fact and "no figure" is not, so a clear that wrote 0 into the amount field
          // would put the same falsehood in the log that it takes out of the column: a reader who
          // reads the amount and not the metadata would see a clear as a figure of nothing. The
          // field says no figure; the metadata says which figure was withdrawn.
          amountMinor: null,
          metadata: { refundOwedMinor: { from: recordedMinor, to: null } },
          // The note is for a person and the metadata is what a query reads. Both say the same
          // thing, and the sentence says the one thing the column cannot: absent is not zero.
          note: `The ${formatEgp(recordedMinor / 100)} this order recorded as still owed was cleared. Nothing was set to zero: the order no longer records an amount owed, which is not the same statement as owing nothing.`,
        },
      });
    });

    return res.status(200).json({ cleared: true, clearedMinor: recordedMinor });
  } catch (error: any) {
    if (error?.code === "CASE_ORDER_GONE") {
      return sendApiError(
        res,
        409,
        "This order changed while the figure was being cleared. Nothing was changed; reload and read it again.",
      );
    }
    // The message reaches an admin's screen, and a Prisma error carries a file path and a code
    // excerpt, so none of it is shown. The transaction did not commit, so nothing was written.
    console.error("clear-refund-owed failed", error);
    return sendApiError(res, 500, "Could not clear the figure. Nothing was saved, so try again.");
  }
};

export const __testing = { isCashOrder };

/**
 * Hand a case to another admin.
 *
 * The one field it writes is the owner. A case whose owner leaves or is on leave
 * would otherwise sit open with nobody watching it, and its order's money stays
 * frozen with it - so the hand-over exists. It deliberately does not touch the
 * money: the release belongs to the case's decision, and the new owner gets no
 * path to a second one.
 */
export const reassignCase = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const caseId = String(req.params.id);
    const adminId = String(req.body?.adminId ?? "");
    if (!adminId) return sendApiError(res, 400, "Name the admin this case should go to.");
    // An id that is not an ObjectId makes prisma throw, and the catch would turn
    // that into a 500. Both ids the route takes are checked here for that reason,
    // and the case id was the one that could still reach findUnique unchecked.
    if (!/^[0-9a-f]{24}$/i.test(caseId)) {
      return sendApiError(res, 400, "That is not a case id.");
    }
    if (!/^[0-9a-f]{24}$/i.test(adminId)) {
      return sendApiError(res, 400, "That is not an account id.");
    }

    const now = new Date();
    const actorId = String((req as any).user?.id);
    // Both reads this decides on happen inside the transaction that writes, for
    // the same reason the owner is picked inside the open's transaction: a target
    // read on the outer client can be blocked or deleted between the check and
    // the write, and the case is then handed to an admin who cannot sign in - a
    // silent version of "nobody owns it", which is the failure the filter exists
    // to prevent.
    const outcome = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const orderCase = await tx.order_cases.findUnique({
        where: { id: caseId },
        select: { id: true, ownerAdminId: true, status: true },
      });
      if (!orderCase) return { kind: "missing" as const };

      // The owner is who follows the case while it is live. Once it is decided the
      // money is settled and nobody is following anything, so a reassignment there
      // is a change with no reader - refused rather than recorded.
      if (orderCase.status !== "open" && orderCase.status !== "awaiting_seller") {
        return { kind: "settled" as const };
      }

      const target = await tx.users.findFirst({
        // The same rule the pool uses, and judged the same way: the role is the
        // filter and the flags are read here, so an admin row whose isDeleted or
        // isBlocked is absent - written before the column existed - counts as live
        // rather than being silently refused as not an admin.
        where: { id: adminId, role: "admin" },
        select: { id: true, isDeleted: true, isBlocked: true },
      });
      if (!target || target.isDeleted === true || target.isBlocked === true) {
        return { kind: "notAdmin" as const };
      }

      if (orderCase.ownerAdminId === adminId) {
        return { kind: "unchanged" as const, ownerAdminId: adminId };
      }

      // A claim, not a blind write: the update only lands if the owner is still
      // the one this request read. Two admins reassigning the same case from A to
      // B and to C would otherwise both succeed, the last commit would win, and
      // both case events would say "from A" - an audit trail of a handover that
      // never happened. The loser answers 409 and writes no event.
      const claim = orderCase.ownerAdminId
        ? { id: caseId, ownerAdminId: orderCase.ownerAdminId }
        : { id: caseId, AND: [unset("ownerAdminId")] };
      const claimed = await tx.order_cases.updateMany({
        where: claim,
        data: { ownerAdminId: adminId },
      });
      if (claimed.count === 0) return { kind: "conflict" as const };

      await tx.case_events.create({
        data: {
          caseId,
          at: now,
          actorType: "admin",
          actorId,
          kind: "reassigned",
          fromStatus: orderCase.status,
          toStatus: orderCase.status,
          note: `Owner changed from ${orderCase.ownerAdminId ?? "nobody"} to ${adminId}.`,
        },
      });
      return { kind: "reassigned" as const, ownerAdminId: adminId };
    });

    if (outcome.kind === "missing") return sendApiError(res, 404, "That case does not exist.");
    if (outcome.kind === "settled") {
      return sendApiError(res, 409, "That case is already decided or closed, so its owner does not change.");
    }
    if (outcome.kind === "notAdmin") {
      return sendApiError(res, 409, "That account is not an admin, so it cannot own a case.");
    }
    if (outcome.kind === "conflict") {
      return sendApiError(res, 409, "Another admin changed this case's owner while you were reassigning it.");
    }
    if (outcome.kind === "unchanged") {
      return res.status(200).json({ reassigned: false, ownerAdminId: outcome.ownerAdminId });
    }
    return res.status(200).json({ reassigned: true, ownerAdminId: outcome.ownerAdminId });
  } catch (error) {
    return next(error);
  }
};

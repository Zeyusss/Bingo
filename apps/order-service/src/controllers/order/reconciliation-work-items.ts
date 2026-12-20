// The queue a person works: the orders the expiry sweep could not settle, listed with the
// one thing that clears them - a decision and a note, and behind them a person's name or a
// named writer (the payment path closes its own row as "system:late-payment").
//
// Row 1193. The sweep now writes a work item instead of skipping the order forever, but a row
// nobody can see is still nobody's work. This is the read and the two writes behind the admin
// screen: list what is waiting, take a row, and record what the payment did.
//
// The decision lands. Row 1139: the queue used to record what a person found and leave the order
// exactly where the sweep found it, so a row was somebody's work and nobody's exit. What a decision
// does to the order now lives in one place (utils/order-expiry-decision), which is also what builds
// the sentences the screen shows - so a label cannot promise a landing this route refuses. The
// writes go through the order's own checks: a completion is completeOrders, the same call the clear
// makes, and the refund arm records only what the order's own record already answers in full.
import { Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { pathParam } from "@packages/middleware/params";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { unset } from "@packages/libs/mongo/unset";
import {
  ORDER_EXPIRY_QUEUE,
  ORDER_EXPIRY_REASON_CODES,
  SYSTEM_DECIDED_BY_PREFIX,
  orderExpiryReasonSentence,
  type OrderExpiryReasonCode,
} from "../../utils/order-expiry-escalation";
import {
  applyExpiryDecision,
  expiryDecisionOptions,
  type ExpiryCompletion,
  type ExpiryOrderFacts,
} from "../../utils/order-expiry-decision";
import { stampedOrderStatuses } from "../../utils/reconciliation-statuses";

const logger = createLogger("order-service");

import {
  WORK_ITEM_DECISIONS,
  decisionSentence,
  isWorkItemDecision,
  type WorkItemDecision,
} from "@packages/utils/reconciliation-work-decisions";

// Re-exported so the route layer and the screen's spec read the one definition rather than a
// second copy of the list.
export { WORK_ITEM_DECISIONS, decisionSentence };
export type { WorkItemDecision };

// A note that says nothing is not a note. Ten characters is short enough for "no payment at
// Stripe" and long enough that an empty string or a single letter cannot stand in for a
// person's reasoning on a row about money.
const MIN_NOTE_LENGTH = 10;

/**
 * The orders waiting for a decision, oldest due first.
 *
 * Undecided rows only: a decided row is the record of a decision, not work, and a list that
 * showed both would bury the work under its own history. The order facts are fetched in one
 * second query rather than per row, and a row whose order has vanished still appears with its
 * order facts null - the work item is the record, and dropping it because the order is gone
 * would delete the only trace that a decision was owed.
 */
export const getReconciliationWorkItems = async (req: any, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;

    // decidedAt is optional, so "undecided" goes through unset(): a plain null filter on Mongo
    // matches neither the absent field nor the null one, and this list would come back empty
    // with no error to say why.
    const where = { queue: ORDER_EXPIRY_QUEUE, AND: [unset("decidedAt")] };

    const [items, total] = await Promise.all([
      prisma.reconciliation_work_items.findMany({
        where,
        skip,
        take: limit,
        // Due first, then oldest written: a row that has been owed longest is the one to
        // work. The id is the tiebreak so a page boundary cannot repeat a row.
        orderBy: [{ dueAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      }),
      prisma.reconciliation_work_items.count({ where }),
    ]);

    // How the decided rows left, grouped by what the person found.
    //
    // `still_unknown` is a legitimate decision and it must not become the default: if most rows
    // leave as it, the mechanism has failed quietly. It cannot appear in this figure, though. A
    // hold writes no decision and leaves `decidedAt` unset, so a row a person could not settle is
    // not in this grouping at all, and reading a zero here as "nobody holds rows" is reading the
    // wrong number. The figure that says so is `held.total` below: the rows that stayed open with a
    // hold on them. How many times each has been held is in the audit log, which records the arm of
    // every decision.
    //
    // All-time unless ?since= names a start, and the response says which window it answered
    // for. All-time is enough to notice the failure - a queue that has stopped producing
    // decisions at all still shows nothing, and one that only ever records still_unknown
    // shows it in a single number - but a window is what makes the figure comparable week to
    // week, so the parameter is here rather than a second endpoint later.
    const sinceRaw = req.query?.since ? new Date(String(req.query.since)) : null;
    const since = sinceRaw && !Number.isNaN(sinceRaw.getTime()) ? sinceRaw : null;
    // Rows are grouped by who decided them as well as by the decision, because the two figures mean
    // different things and only one of them is the queue's own health. `decisions` is what a person
    // found. A row a named writer closed ("system:<cause>") is not a finding: it is the payment path
    // answering the question the row was raised about, and counting it under payment_taken would
    // inflate the one number that is supposed to show a queue failing quietly.
    //
    // A null decidedByType is counted as a person's, and that is an assumption rather than a
    // measurement: on deploy day every row in this collection is null, and whether Prisma returns
    // them as a null group or drops them from the grouping is not something a case over a mock can
    // show. If they are dropped, decisions undercounts by every pre-column row. The rule stands -
    // both machine causes set their type, so a null is a writer that did not, and reading it as a
    // machine close would hide work nobody has done - and `decisions` + `systemCloses` is every
    // decided row in the window. Measuring it needs a database.
    const decided = await prisma.reconciliation_work_items.groupBy({
      by: ["decision", "decidedByType"],
      where: {
        queue: ORDER_EXPIRY_QUEUE,
        decidedAt: since ? { gte: since } : { isSet: true },
      },
      _count: { _all: true },
    });
    const decisions: Record<string, number> = {};
    let systemCloses = 0;
    for (const entry of decided ?? []) {
      const count = Number((entry as any)._count?._all ?? 0);
      if (String((entry as any).decidedByType ?? "").startsWith(SYSTEM_DECIDED_BY_PREFIX)) {
        systemCloses += count;
        continue;
      }
      const key = String(entry.decision ?? "unknown");
      decisions[key] = (decisions[key] ?? 0) + count;
    }

    // Past due and still undecided. The due time is what tells an aging row from a fresh one,
    // and a count is the figure a person can read without opening the queue.
    const overdue = await prisma.reconciliation_work_items.count({
      where: { queue: ORDER_EXPIRY_QUEUE, dueAt: { lt: new Date() }, AND: [unset("decidedAt")] },
    });

    // The held rows: a person looked and the money could not be read, so the row stays open with the
    // reason on it. Both halves of this require `heldAt` set AND `decidedAt` unset, because a hold
    // that was later decided leaves a row carrying both - and a count that reported it as held would
    // make the one figure that exists to show the queue failing quietly count the wrong thing.
    //
    // Sorted by the hold, oldest first: every row in this view has `heldAt` by construction, so this
    // is an ordering over a field that is always present, which is the only kind this box can be
    // sure of without a database.
    const heldWhere = {
      queue: ORDER_EXPIRY_QUEUE,
      heldAt: { isSet: true },
      AND: [unset("decidedAt")],
    };
    const [heldRows, heldTotal] = await Promise.all([
      prisma.reconciliation_work_items.findMany({
        where: heldWhere,
        take: limit,
        orderBy: [{ heldAt: "asc" }, { id: "asc" }],
      }),
      prisma.reconciliation_work_items.count({ where: heldWhere }),
    ]);
    const heldOrderIds = heldRows.map((row: any) => String(row.subjectId));
    const heldOrders = heldOrderIds.length
      ? await prisma.orders.findMany({
          where: { id: { in: heldOrderIds } },
          select: {
            id: true,
            status: true,
            total: true,
            refundStatus: true,
            refundedMinor: true,
            refundOwedMinor: true,
            user: { select: { id: true, name: true } },
            shop: { select: { id: true, name: true } },
          },
        })
      : [];
    const heldOrderById = new Map(heldOrders.map((order: any) => [String(order.id), order]));

    const orderIds = items.map((item: any) => String(item.subjectId));
    const orders = orderIds.length
      ? await prisma.orders.findMany({
          where: { id: { in: orderIds } },
          // Only what the decision needs. The order row carries addresses and payment ids
          // this queue has no use for, and the buyer is id and name on purpose: an admin list
          // is not the place to widen what the dashboard holds about a buyer.
          select: {
            id: true,
            status: true,
            total: true,
            paymentMethod: true,
            paymentIntentId: true,
            userId: true,
            isDeleted: true,
            refundStatus: true,
            refundedMinor: true,
            // The three fields the decision plan reads on top of the money columns. Without them the
            // screen would build its options from a hole: `needsReconciliationAt` is what says the
            // stamp is present, and it is half of every CAS in the applier.
            refundOwedMinor: true,
            // The bank's loss record, because the status cannot carry it: the lost-chargeback
            // close writes this and clears `refundStatus` on the paths that act on one, and a row
            // that reached the close carrying "disputed" keeps the status beside the loss. Without
            // it the options built below tell a person the bank is still deciding a payment it
            // has already taken.
            chargebackLostAt: true,
            chargebackLostMinor: true,
            deliveryStatus: true,
            needsReconciliationAt: true,
            // The list preview and the decide path both need it: it is what says the stamp is the
            // expiry queue's to clear, so the options shown match the ones that would run.
            reconciliationKind: true,
            checkoutExpiresAt: true,
            createdAt: true,
            user: { select: { id: true, name: true } },
            shop: { select: { id: true, name: true } },
          },
        })
      : [];
    const orderById = new Map(orders.map((order: any) => [String(order.id), order]));

    res.status(200).json({
      success: true,
      items: items.map((item: any) => {
        const order = orderById.get(String(item.subjectId)) ?? null;
        return {
          id: String(item.id),
          subjectId: String(item.subjectId),
          queue: item.queue,
          reasonCode: item.reasonCode,
          ownerId: item.ownerId ? String(item.ownerId) : null,
          dueAt: item.dueAt,
          createdAt: item.createdAt,
          // Why this row exists, in the order's own words: the sentence the sweep stamped with, which
          // is the same string the order carries (order-expiry-escalation.ts:40-47). A row whose code
          // this build does not know says so instead of guessing.
          whyItIsHere: whyItIsHere(item.reasonCode),
          // A held row is still in this list, so it says so where a person reads it rather than only
          // in the held count.
          held: item.heldAt
            ? {
                at: item.heldAt,
                by: item.heldBy ? String(item.heldBy) : null,
                reason: item.heldReason ?? null,
              }
            : null,
          order,
          // What each decision would do to this order, built by the same function the handler runs,
          // so the label and the landing cannot drift apart.
          options: expiryDecisionOptions(order as ExpiryOrderFacts | null),
        };
      }),
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      total,
      overdue,
      // Decided rows by what a person found, so the shape of the record is visible without a
      // second query: a queue where still_unknown dominates has stopped doing its job.
      // `systemCloses` is the rest of the decided rows - the ones a named writer closed - so
      // `decisions` + `systemCloses` is every decided row in the window. `decisionsSince` is the
      // window those counts cover, or null for all-time.
      decisions,
      systemCloses,
      decisionsSince: since ? since.toISOString() : null,
      // The second figure the health reading needs. `decisions` counts rows that left with a finding;
      // `held` counts rows that stayed because the money could not be read. A queue whose rows mostly
      // end in a handoff is a statement about the operator powers, not about the people working it,
      // and it is only visible if both numbers are in the same response.
      held: {
        total: heldTotal,
        items: heldRows.map((row: any) => ({
          id: String(row.id),
          subjectId: String(row.subjectId),
          reasonCode: row.reasonCode,
          whyItIsHere: whyItIsHere(row.reasonCode),
          heldAt: row.heldAt,
          heldBy: row.heldBy ? String(row.heldBy) : null,
          heldReason: row.heldReason ?? null,
          order: heldOrderById.get(String(row.subjectId)) ?? null,
        })),
      },
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Takes a row: it is this admin's now, and the list shows who is on it.
 *
 * Claimed with `ownerId: null` in the where, so two admins opening the same row do not both
 * end up believing they own it - the second one is told it is already taken rather than
 * silently overwriting the first. Taking a row does not decide it, and a decided row cannot
 * be taken.
 */
export const takeReconciliationWorkItem = async (req: any, res: Response, next: NextFunction) => {
  try {
    const id = pathParam(req, "id");
    const existing = await prisma.reconciliation_work_items.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError("That queue row does not exist.");
    if (existing.decidedAt) {
      throw new ValidationError("This row already has a decision recorded, so there is nothing left to take.");
    }

    const claimed = await prisma.reconciliation_work_items.updateMany({
      where: { id, AND: [unset("decidedAt"), unset("ownerId")] },
      data: { ownerId: req.user.id },
    });
    if (claimed.count === 0) {
      const now = await prisma.reconciliation_work_items.findUnique({ where: { id } });
      if (now?.decidedAt) {
        throw new ValidationError("This row already has a decision recorded, so there is nothing left to take.");
      }
      return res.status(409).json({
        success: false,
        message: "Someone else took this row first. Reload the queue to see whose it is.",
      });
    }

    logger.info(`Admin ${req.user.id} took reconciliation work item ${id} (order ${existing.subjectId}).`);
    res.status(200).json({
      success: true,
      item: { id, ownerId: String(req.user.id) },
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Records the decision, and lands it on the order.
 *
 * Both halves of Zeyad's ruling are enforced here rather than by the screen: a decision needs
 * a named person (the caller, written to `decidedBy`) and a note that says something. An
 * empty note is refused, and so is a second decision on the same row - the first one is the
 * record.
 *
 * What the decision does to the order is the applier's, not this handler's: it validates, calls
 * the applier, writes the audit row and answers. The applier owns the transaction, the CAS and the
 * one call that cannot share a transaction with it (a completion opens its own), and it returns
 * which arm ran - applied, recorded, refused or held - so the audit row says what happened rather
 * than what was asked for.
 */
export const decideReconciliationWorkItem = async (req: any, res: Response, next: NextFunction) => {
  try {
    const id = pathParam(req, "id");
    const decision = String(req.body?.decision ?? "").trim() as WorkItemDecision;
    const note = String(req.body?.note ?? "").trim();

    if (!isWorkItemDecision(decision)) {
      throw new ValidationError(
        `Which decision? Record one of: ${WORK_ITEM_DECISIONS.join(", ")}.`,
      );
    }
    if (note.length < MIN_NOTE_LENGTH) {
      throw new ValidationError(
        "Write what you found before recording the decision: the note is the record of why this row left the queue.",
      );
    }

    const existing = await prisma.reconciliation_work_items.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError("That queue row does not exist.");
    if (existing.decidedAt) {
      throw new ValidationError("This row already has a decision recorded. A second one would overwrite the record.");
    }

    const actorId = String(req.user.id);
    const orderId = String(existing.subjectId);
    const now = new Date();

    const applied = await applyExpiryDecision(
      {
        prisma,
        // The completion is the one landing that cannot share the applier's transaction: it opens
        // its own and takes stock. This is the clear's own call, so the outcome a person sees here
        // is the one the clear already documents.
        completeOrder: (order, context) => completeStampedOrder(order, context),
        logger,
      },
      { orderId, decision, actorId, note, now },
    );

    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      select: { id: true, shopId: true },
    });
    // Outside the transaction, and it stays there: the row itself carries decidedBy, decidedByType,
    // decidedAt and the note, so this is a second copy for the audit trail, and an audit failure
    // must not roll back a write that moved money (row 1247).
    //
    // `arm` is the point of this metadata: applied, recorded, refused or held says what the
    // decision actually did, and a refused decision leaves the same record as one that landed
    // except for this field. `refundKind` is the reading that decided the refund arm, from the
    // order's own record - this route asks the provider nothing.
    await writeAuditLog({
      actorType: "admin",
      actorId,
      shopId: order?.shopId ?? null,
      action: "order.reconciliation_work_item_decided",
      targetType: "order",
      targetId: orderId,
      metadata: {
        decision,
        note: note.slice(0, 500),
        reasonCode: existing.reasonCode,
        arm: applied.arm,
        landing: applied.landing,
        refusalReason: applied.reason,
        orderStatus: applied.orderStatus,
        refundKind: applied.refundKind,
        refundReading: "order_record",
      },
      requestId: req.requestId ?? null,
    });

    if (applied.arm === "refused") {
      if (applied.reason === "row_missing") throw new NotFoundError(applied.sentence);
      if (applied.reason === "row_already_decided") throw new ValidationError(applied.sentence);
      // The applier's sentence, not a bare "Order not found.": it is the one that says nothing was
      // recorded, which is what the person needs to know about their decision.
      if (applied.reason === "order_missing") throw new NotFoundError(applied.sentence);
      logger.warning(
        `Admin ${actorId} could not record ${decision} on reconciliation work item ${id} (order ${orderId}): ${applied.reason}. ${applied.sentence}`,
      );
      return res.status(409).json({ success: false, message: applied.sentence });
    }

    logger.info(
      `Admin ${actorId} decided reconciliation work item ${id} (order ${orderId}) as ${decision} (${applied.arm}${
        applied.landing ? `: ${applied.landing}` : ""
      }): ${decisionSentence(decision)}.`,
    );
    res.status(200).json({
      success: true,
      item: {
        id,
        decision,
        decided: applied.arm !== "held",
        held: applied.arm === "held",
        arm: applied.arm,
        landing: applied.landing,
        sentence: applied.sentence,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// The sentence for a row's code, from the one map the order's own stamp is written from. A code this
// build does not know says so rather than borrowing the nearest sentence: a screen that explained an
// unknown row with the wrong reason would send the person to the wrong place.
const whyItIsHere = (code: string): string =>
  (ORDER_EXPIRY_REASON_CODES as readonly string[]).includes(code)
    ? orderExpiryReasonSentence(code as OrderExpiryReasonCode)
    : `Queued for a reason this screen does not know (${code}).`;

/**
 * Completes a stamped order, through the call the reconciliation clear already makes.
 *
 * Split from the applier because it cannot join the applier's transaction: `completeOrders` opens its
 * own and takes stock inside it. The applier owns the ordering (complete first, record second) and
 * this owns the call, so neither has to know the other's rules.
 *
 * The two refusals the clear documents are returned as codes rather than sentences: the applier owns
 * the words, so the sentence a person reads on the screen and the sentence they get here are one.
 */
const completeStampedOrder = async (
  order: any,
  context: { now: Date; actorId: string; note: string },
): Promise<ExpiryCompletion> => {
  // Completion needs the buyer's id: it is what the cart cleanup and the coupon redemption are filed
  // against, and a row without one would throw out of findUnique as a 500.
  if (!order?.userId) return { completed: false, refusal: "no_buyer" };
  const buyer = await prisma.users.findUnique({
    where: { id: String(order.userId) },
    select: { id: true, name: true, email: true },
  });
  if (!buyer) return { completed: false, refusal: "no_buyer" };

  // Required inside the call rather than imported at the top: shared.ts loads the Stripe client at
  // module load, and a deployment with no card key must still be able to load this controller. Same
  // pattern as reconciliation.ts's processRefund require, for the same reason.
  const { completeOrders, CouponCapReachedError, OutOfStockError } = require("./shared");

  try {
    const completed = await completeOrders(
      [order],
      buyer,
      {
        status: "Paid",
        ...(order.paymentIntentId ? { paymentIntentId: order.paymentIntentId } : {}),
        // Only what the order recorded: an unrecorded rail stays unrecorded rather than
        // being stamped as a card on the admin's own action.
        ...(order.paymentMethod ? { paymentMethod: order.paymentMethod } : {}),
        // Cleared in the same update that claims the order, exactly as the clear does it.
        needsReconciliationAt: null,
        reconciliationClearedAt: context.now,
        reconciliationClearedBy: context.actorId,
        reconciliationClearedReason: context.note.slice(0, 500),
      },
      order.paymentMethod ?? "Credit Card",
      stampedOrderStatuses(),
      { claimStampedOrder: true, stockOnly: true },
    );
    return { completed: Array.isArray(completed) && completed.length > 0 };
  } catch (error) {
    if (error instanceof OutOfStockError) return { completed: false, refusal: "stock_short" };
    if (error instanceof CouponCapReachedError) return { completed: false, refusal: "coupon_refused" };
    throw error;
  }
};

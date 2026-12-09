// The queue a person works: the orders the expiry sweep could not settle, listed with the
// one thing that clears them - a decision and a note, and behind them a person's name or a
// named writer (the payment path closes its own row as "system:late-payment").
//
// Row 1193. The sweep now writes a work item instead of skipping the order forever, but a row
// nobody can see is still nobody's work. This is the read and the two writes behind the admin
// screen: list what is waiting, take a row, and record what the payment did.
//
// The decision records what a person found. It never moves the order: nothing here completes,
// cancels, expires or refunds one. That is deliberate - Zeyad's ruling is that a row the
// automatic action refused goes to a person for a decision, and a queue that also acted would
// be a second path that spends money without the checks the order's own routes make. A screen
// that offered one would be promising an action this route does not perform.
import { Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { pathParam } from "@packages/middleware/params";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { unset } from "@packages/libs/mongo/unset";
import { ORDER_EXPIRY_QUEUE, SYSTEM_DECIDED_BY_PREFIX } from "../../utils/order-expiry-escalation";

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

    // How the decided rows left, grouped by what the person found. `still_unknown` is a
    // legitimate decision, and it must not become the default: if most rows leave as it, the
    // mechanism has failed quietly, and this is the figure that says so.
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
            refundStatus: true,
            refundedMinor: true,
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
      items: items.map((item: any) => ({
        id: String(item.id),
        subjectId: String(item.subjectId),
        queue: item.queue,
        reasonCode: item.reasonCode,
        ownerId: item.ownerId ? String(item.ownerId) : null,
        dueAt: item.dueAt,
        createdAt: item.createdAt,
        order: orderById.get(String(item.subjectId)) ?? null,
      })),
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
 * Records the decision, and with it the row leaves the queue.
 *
 * Both halves of Zeyad's ruling are enforced here rather than by the screen: a decision needs
 * a named person (the caller, written to `decidedBy`) and a note that says something. An
 * empty note is refused, and so is a second decision on the same row - the first one is the
 * record.
 *
 * The order is not written. Nothing in this route completes, cancels, refunds or expires it;
 * whatever the decision says has to happen happens through the order's own route, which is
 * the one that re-checks stock, money and the case rules.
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

    const decided = await prisma.reconciliation_work_items.updateMany({
      where: { id, AND: [unset("decidedAt")] },
      data: {
        decidedAt: new Date(),
        decidedBy: req.user.id,
        // "admin" is the person type of the decidedByType convention stated on the constant in
        // order-expiry-escalation.ts, so a reader of a decided row never has to guess whether an
        // unset type means a person or a row written before the column existed.
        decidedByType: "admin",
        decisionNote: note,
        // The person who decided is the owner even if nobody took the row first: a decision
        // with no owner is the row Zeyad objected to.
        ownerId: existing.ownerId ?? req.user.id,
        // The decision is in the note and in decidedBy; the code stays as written, because it
        // says why the sweep could not settle the order, not what a person then found.
        decision: decision,
      },
    });
    if (decided.count === 0) {
      throw new ValidationError("Someone else recorded a decision on this row while you were writing yours. Reload the queue.");
    }

    const order = await prisma.orders.findUnique({
      where: { id: String(existing.subjectId) },
      select: { id: true, shopId: true },
    });
    await writeAuditLog({
      actorType: "admin",
      actorId: req.user.id,
      shopId: order?.shopId ?? null,
      action: "order.reconciliation_work_item_decided",
      targetType: "order",
      targetId: String(existing.subjectId),
      metadata: { decision, note: note.slice(0, 500), reasonCode: existing.reasonCode },
      requestId: req.requestId ?? null,
    });

    logger.info(
      `Admin ${req.user.id} decided reconciliation work item ${id} (order ${existing.subjectId}) as ${decision}: ${decisionSentence(decision)}.`,
    );
    res.status(200).json({ success: true, item: { id, decision, decided: true } });
  } catch (error) {
    return next(error);
  }
};

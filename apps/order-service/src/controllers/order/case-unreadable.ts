// The operator's side of an unreadable case: what the sweep found, and the one way out.
//
// The sweep names a case document it could not convert, and #1843 records one incident per case and
// generation. Nothing showed them, so an unreadable case was an incident nobody could see and the
// sweep a job that recorded a non-success every quarter hour with no consumer. This is the reader and
// the exit.
//
// The exit is `recordVerifiedRepair`, which refuses unless the document converts when it is read now.
// There is deliberately no "dismiss" or "silence" here: an incident list whose exit is "make this go
// away" is a different instrument from one whose exit is "I fixed it and can prove it", and the first
// turns a permanently red job into a quiet one.
import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { unset } from "@packages/libs/mongo/unset";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { recordVerifiedRepair } from "../../utils/case-unreadable-incidents";

const PAGE_SIZE = 20;

/**
 * The stored value of the field that failed, read without the typed client.
 *
 * The typed client is what refuses the document, so it cannot be asked what the value is. A raw
 * projection returns whatever is in the field - `null` when it holds an explicit null, absent when it
 * was never written - which is the difference a person repairing it needs to see. A read that fails
 * says so rather than pretending the value is empty.
 */
const storedValueOf = async (
  caseId: string,
  field: string,
): Promise<{ value?: unknown; absent?: boolean; error?: string }> => {
  try {
    const answer = (await (prisma as any).order_cases.aggregateRaw({
      pipeline: [{ $match: { _id: { $oid: caseId } } }, { $project: { [field]: 1 } }],
    })) as any[];
    const row = Array.isArray(answer) ? answer[0] : undefined;
    if (!row) return { error: "the case document was not found" };
    // Absent and null are different facts about the document, and the repair differs with them: a
    // missing required column is a write that never happened, an explicit null is a write that
    // landed empty.
    if (row[field] === undefined) return { value: null, absent: true };
    return { value: row[field], absent: false };
  } catch (error: any) {
    return { error: `the stored value could not be read: ${error?.message ?? error}` };
  }
};

/**
 * The incidents still open, newest observation first.
 *
 * Open means `unset("resolvedAt")`, the same filter the repair's close uses: a row written by the
 * sweep never carried the column, and a plain `resolvedAt: null` would match none of them - the list
 * would be empty on every database that has ever reported an unreadable case.
 */
export const listUnreadableCases = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? PAGE_SIZE) || PAGE_SIZE));
    const where = { AND: [unset("resolvedAt")] };
    const [rows, total] = await Promise.all([
      (prisma as any).case_unreadable_incidents.findMany({
        where,
        orderBy: [{ observedAt: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      (prisma as any).case_unreadable_incidents.count({ where }),
    ]);

    const incidents = await Promise.all(
      ((rows ?? []) as any[]).map(async (row: any) => {
        const caseId = String(row.caseId);
        const field = String(row.field ?? "");
        // The order, so the row can be reached: a targeted select converts only the fields it asks
        // for, which is the same reason the sweep's id-only read works on a broken document.
        let orderId: string | null = null;
        try {
          const one = await (prisma as any).order_cases.findUnique({
            where: { id: caseId },
            select: { id: true, orderId: true },
          });
          orderId = one?.orderId ? String(one.orderId) : null;
        } catch {
          orderId = null;
        }
        return {
          id: String(row.id),
          caseId,
          orderId,
          field,
          step: String(row.step ?? ""),
          observedAt: row.observedAt,
          runId: String(row.runId ?? ""),
          // The four things the screen exists to show, and the stored value is the fourth: without
          // it a person knows a field is wrong but not what is in it.
          storedValue: await storedValueOf(caseId, field),
        };
      }),
    );

    res.status(200).json({
      incidents,
      pagination: {
        page,
        limit,
        total: Number(total ?? 0),
        totalPages: Math.max(1, Math.ceil(Number(total ?? 0) / limit)),
      },
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Record that a case was repaired, and close its incidents.
 *
 * The write is the module's, not this route's: it re-reads the document and refuses when it still
 * does not convert, when there is no such case, or when no note says what was done. Each refusal
 * comes back as a 409 carrying the module's own words, because "the case still does not convert" and
 * "no case exists with that id" are different answers and a generic 400 would hide which one
 * happened.
 */
export const recordCaseRepair = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const caseId = String(req.params.id ?? "");
    const note = String((req.body ?? {}).note ?? "");
    const adminId = String((req as any).user?.id ?? "");
    const result = await recordVerifiedRepair({ db: prisma as any, caseId, adminId, note });
    if (!result.ok) return sendApiError(res, 409, result.reason);
    res.status(200).json({ success: true, repairEventId: result.repairEventId, closed: result.closed });
  } catch (error) {
    return next(error);
  }
};

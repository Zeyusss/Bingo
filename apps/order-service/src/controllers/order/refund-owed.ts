import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { pathParam } from "@packages/middleware/params";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { formatEgp, toMinorUnits } from "@packages/utils/currency";

const OBJECT_ID = /^[0-9a-f]{24}$/i;

/**
 * Record what an order's refund owes, from a person's input.
 *
 * Both no-cap refusals tell a person to "record what is owed on the order first", and until this
 * route nothing did: the writers of `refundOwedMinor` are the cancel and expiry computation, a case
 * decision, the restore, the sweep and the backfill script, and none of them takes a figure from a
 * person. So a capless reconciliation row was told to do something no endpoint did, and sat there
 * for good - except on an order with an open case, where deciding the case writes the amount.
 *
 * Zero is a figure a person can record, and it is not the same thing as "not recorded": a submitted
 * zero stores zero and reads back as a recorded zero, which is what stops the row's "No amount
 * recorded" cell saying that about an order somebody has looked at.
 *
 * The figure cannot exceed what the order can still owe. That is its total less what has already
 * gone back: a decision and the admin clear both write `refundedMinor` as a running total, and a cap
 * of the whole total on a half-refunded order would let a decision pay the same money twice. So the
 * handler reads the total and that figure in the same transaction, refuses anything above the
 * difference, and names both figures in the refusal.
 *
 * A blank amount is refused rather than treated as a clear. It used to unset the column, and that
 * made one click on an empty form erase a figure a person had set, with nothing to tell "I meant to
 * clear this" from "I did not type anything". A wrong figure is corrected by recording the right
 * one; a clear, if it is ever genuinely needed, gets its own control and its own confirmation.
 *
 * The reason is required and travels in the audit entry. It is not written to `refundNote`: that
 * column carries why a refund needs a person, in the provider's or the case's words, and a person's
 * note about a figure would overwrite the sentence the queue shows.
 */
export const recordRefundOwed = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = pathParam(req, "id");
    if (!OBJECT_ID.test(orderId)) return sendApiError(res, 400, "That is not an order id.");

    const body = (req.body ?? {}) as Record<string, unknown>;
    const reason = String(body.reason ?? "").trim();
    if (!reason) {
      // Not a formality: the audit entry is the only place this figure's provenance is kept, and a
      // figure about someone's money with no recorded reason is a number a later reader cannot
      // check against anything.
      return sendApiError(res, 400, "Say why this amount is being recorded. The reason is the only record of it.");
    }

    // A number, or a string of digits. Not `Number(raw)`: that accepts `[]`, `[2500]`, `true` and
    // `false` as 0, 2500, 1 and 0, and "recorded 1 piastre" from a boolean is a row somebody has to
    // explain later. The form sends the string a person typed, uncoerced, so the route is the only
    // place the value is judged - a caller that coerced first turned "abc" into a clear.
    const raw = body.amountMinor;
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : null;
    if (text === null || !/^\d+$/.test(text)) {
      return sendApiError(
        res,
        400,
        "Enter the amount in piastres as a whole number, for example 25000. A blank or unreadable amount is not recorded: nothing is cleared by leaving it empty.",
      );
    }
    const amountMinor = Number(text);

    const written = await prisma.$transaction(async (tx: any) => {
      // Read inside the transaction that writes: what a refund owes cannot exceed what the order
      // took, and the total is the only figure on the row that says so.
      const order = await tx.orders.findUnique({
        where: { id: orderId },
        // The money already back is part of the bound: what a refund owes cannot exceed what the
        // order took and has not already returned, and a cap of the whole total on a half-refunded
        // order would let a decision pay the same money twice.
        select: { total: true, refundedMinor: true },
      });
      if (!order) return { kind: "missing" as const };
      const totalMinor = toMinorUnits(order.total);
      if (totalMinor === null || totalMinor <= 0) {
        // Nothing to check the figure against. Recording one anyway would put a number on the queue
        // that no order row can bound, which is the defect this route exists to stop, reversed.
        return { kind: "no-total" as const };
      }
      const refunded = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
      const leftMinor = Math.max(0, totalMinor - refunded);
      if (amountMinor > leftMinor) return { kind: "over" as const, totalMinor, leftMinor };
      const updated = await tx.orders.updateMany({
        where: { id: orderId, isDeleted: false },
        data: { refundOwedMinor: amountMinor, updatedAt: new Date() },
      });
      if (updated.count !== 1) return { kind: "missing" as const };
      // The audit entry rather than the route-level helper: that one records the action and the
      // names of the fields a caller sent, and the field this route exists for is the reason's text.
      // Inside the transaction and asked to throw, so the figure and its provenance land together or
      // not at all - this entry is the only record of why the figure is what it is.
      await writeAuditLog({
        actorType: "admin",
        actorId: String((req as any).user?.id ?? "") || null,
        action: "order.refund_owed_recorded",
        targetType: "order",
        targetId: orderId,
        metadata: { amountMinor, reason },
        requestId: (req as any).requestId ?? null,
      }, tx, { throwOnFailure: true });
      return { kind: "recorded" as const };
    });
    if (written.kind === "missing") return sendApiError(res, 404, "No order with that id.");
    if (written.kind === "no-total") {
      return sendApiError(res, 400, "This order records no total, so there is nothing to check an amount against. Nothing was recorded.");
    }
    if (written.kind === "over") {
      // Through formatEgp, not toFixed: this sentence is rendered verbatim beside the row, and a
      // hand-rolled string prints "12500.00 EGP" where every other screen prints "12,500.00 EGP".
      return sendApiError(
        res,
        400,
        `That is more than this order can still owe. It has ${formatEgp(written.leftMinor / 100)} left to refund out of ${formatEgp(written.totalMinor / 100)}, and a refund cannot owe more than the order took and has not already returned.`,
      );
    }

    return res.status(200).json({ success: true, refundOwedMinor: amountMinor });
  } catch (error) {
    return next(error);
  }
};

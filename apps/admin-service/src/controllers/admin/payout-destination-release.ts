import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import { pathParam } from "@packages/middleware/params";
import { coolingOpensLabel } from "@packages/utils/seller-payout-destinations";
import { auditAdminAction } from "../../utils/admin-audit";

/**
 * Clear a payout destination's hold: the one thing a person can do to open it sooner.
 *
 * It is a DATE WRITE, not a switch. The hold lives on the destination row as `payableAfter`, and
 * releasing it sets that date to now - so this cannot become a third door: whether money may leave
 * at all is still the withdrawals switch, and how much is still the cap. It cannot outlive the row
 * either: archiving the destination takes the release with it, and adding a new one starts a new
 * hold, because a new row is written with a new date.
 *
 * The row this leaves behind is the reason it exists: a legitimate seller who changed their wallet
 * and needs the money today is unblocked by a named operator, and the old date is in the trail, so
 * "who opened this, and what was it before" is answered by the record rather than by memory.
 */
/**
 * The answer when there is nothing to do. One string rather than two copies: the register in
 * `scripts/money-refusal-surface-allowlist.json` counts the sentences a money surface composes, and a
 * second literal of the same sentence would read there as a second composition.
 */
const ALREADY_OPEN_MESSAGE =
  "That destination was already open, so nothing was changed and nothing was recorded.";

export const releasePayoutDestinationHold = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const methodId = pathParam(req, "methodId");
    if (!/^[0-9a-fA-F]{24}$/.test(methodId)) {
      return res.status(400).json({ status: "error", message: "Invalid destination id." });
    }

    const row: any = await prisma.seller_payout_methods.findUnique({
      where: { id: methodId },
      select: {
        id: true,
        shopId: true,
        // The seller, not the shop. `audit-logs` filters on targetType and targetId, and every other
        // seller-targeted write in this service files the seller's id - so a row filed under the shop
        // is one no trail filtered on the seller can find, which is the only question this row exists
        // to answer.
        sellerId: true,
        type: true,
        payableAfter: true,
        archivedAt: true,
      },
    });
    if (!row) {
      return res.status(404).json({ success: false, message: "That payout destination was not found." });
    }
    if (row.archivedAt) {
      // A retired destination is not one a release can help: the row is the record of where a
      // payout went, and opening a hold on it would promise money a seller can no longer send.
      return res.status(409).json({
        success: false,
        message: "That payout destination was removed, so there is no hold to clear. The seller can add a new one.",
      });
    }

    const now = new Date();
    const before = row.payableAfter ?? null;
    // Already open: no write and no row, for the same reason the withdrawals switch records flips
    // and not presses. The screen says so rather than reporting a change that did not happen.
    const wasOpen = before === null || new Date(before).getTime() <= now.getTime();
    if (wasOpen) {
      return res.status(200).json({
        success: true,
        released: false,
        message: ALREADY_OPEN_MESSAGE,
        payableAfter: before,
      });
    }

    // Conditional on the date this handler read, not just on the id. A re-hold written between the
    // read above and this write - a re-verification, a second identifier, an archive and re-add on the
    // same row - would otherwise be released by a handler that never saw it, and the trail would name
    // the older date as `from`: a row saying an operator opened a hold that was not the one they
    // opened. The condition is the compare half of a compare-and-swap, and `from` above is what the
    // swap is against.
    const written = await prisma.seller_payout_methods.updateMany({
      where: { id: methodId, payableAfter: before },
      data: { payableAfter: now },
    });
    if (written.count !== 1) {
      // The row moved. Answer from the row as it is now rather than writing a trail that would be
      // wrong about what it replaced.
      const again: any = await prisma.seller_payout_methods.findUnique({
        where: { id: methodId },
        select: { payableAfter: true, archivedAt: true },
      });
      if (!again) {
        return res.status(404).json({ success: false, message: "That payout destination was not found." });
      }
      const openNow =
        !again.archivedAt &&
        (again.payableAfter === null || new Date(again.payableAfter).getTime() <= now.getTime());
      if (openNow) {
        return res.status(200).json({
          success: true,
          released: false,
          message: ALREADY_OPEN_MESSAGE,
          payableAfter: again.payableAfter ?? null,
        });
      }
      return res.status(409).json({
        success: false,
        message:
          "This destination's hold changed while it was being released, so nothing was recorded. Reload the queue and release it again.",
      });
    }

    await auditAdminAction(
      req,
      "seller.payout_destination_release",
      { type: "seller", id: String(row.sellerId ?? ""), label: `destination ${methodId}` },
      {
        methodId,
        type: String(row.type ?? ""),
        // Both dates, in the trail: the old one is the half that says how much of the hold was
        // skipped, and it is gone from the row once this write lands.
        from: before,
        to: now,
        wasHeldUntil: coolingOpensLabel(before),
      },
    );

    return res.status(200).json({
      success: true,
      released: true,
      message: "The hold is cleared. The seller can request a withdrawal against this destination now.",
      payableAfter: now,
    });
  } catch (error) {
    return next(error);
  }
};

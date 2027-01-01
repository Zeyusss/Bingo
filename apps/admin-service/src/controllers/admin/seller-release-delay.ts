import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import { pathParam } from "@packages/middleware/params";
import { TRUST_LADDER_BOUNDS } from "@packages/utils/trust-ladder";
import { auditAdminAction } from "../../utils/admin-audit";

/**
 * The per-seller release hold: `sellers.releaseDelayDays`, which existed in the schema and which
 * nothing wrote.
 *
 * It is the override the ladder has no rung for - a shop that needs a longer hold than fourteen days,
 * or one an admin has decided to release with no wait after the sale. It is a WAIT and not a switch:
 * the door is still the withdrawals switch and the ceiling is still the cap, so this decides when one
 * shop's money becomes available and never whether money may leave at all.
 *
 * **Clearing it is a decision too.** `releaseDelayDays: null` (or an empty string from a form) puts
 * the shop back on the ladder, which is a different state from an override of zero - zero means "no
 * wait after the sale, still never before the delivery floor", and a screen that read the two the
 * same way would promise a seller their money the moment a parcel is posted.
 */
export const updateSellerReleaseDelay = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");
    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res.status(400).json({ status: "error", message: "Invalid sellerId format" });
    }

    const raw = (req.body ?? {}).releaseDelayDays;
    const clears = raw === null || (typeof raw === "string" && raw.trim() === "");
    const value = clears ? null : typeof raw === "string" ? Number(raw) : raw;
    if (!clears) {
      const bounds = TRUST_LADDER_BOUNDS.overrideDelayDays;
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < bounds.min ||
        value > bounds.max
      ) {
        return res.status(400).json({
          success: false,
          message: `The hold has to be a whole number of days from ${bounds.min} to ${bounds.max}, or empty to put the seller back on the trust ladder.`,
        });
      }
    }

    const seller: any = await prisma.sellers.findUnique({
      where: { id: sellerId },
      select: { id: true, email: true, releaseDelayDays: true },
    });
    if (!seller) {
      return res.status(404).json({ success: false, message: "Seller not found" });
    }

    const before = typeof seller.releaseDelayDays === "number" ? seller.releaseDelayDays : null;
    const updated = await prisma.sellers.update({
      where: { id: sellerId },
      data: { releaseDelayDays: value },
      select: { releaseDelayDays: true },
    });

    await auditAdminAction(
      req,
      "seller.release_delay",
      { type: "seller", id: sellerId, label: seller.email },
      { from: before, to: value },
    );

    return res.status(200).json({
      success: true,
      releaseDelayDays: updated.releaseDelayDays ?? null,
      // Which of the two states the seller is now in, named rather than inferred from a number: an
      // override of zero and no override at all are different rules about the same shop.
      override: typeof updated.releaseDelayDays === "number",
    });
  } catch (error) {
    return next(error);
  }
};

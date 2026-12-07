import { ForbiddenError, NotFoundError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { sendZodValidationError } from "@packages/libs/validation/zodValidation";
import { NextFunction, Response } from "express";
import { createDiscountCodesSchema } from "../../schemas/product.schemas";
import { pathParam } from "@packages/middleware/params";
import {
  MAX_ACTIVE_DISCOUNT_CODES,
  canCreateDiscountCode,
} from "@packages/utils/discount-code";

// create discount code
export const createDiscountCodes = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const parsed = createDiscountCodesSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendZodValidationError(res, parsed.error);
    }
    const {
      public_name,
      discountType,
      discountValue,
      discountCode,
      expiresAt,
      maxUses,
      perUserLimit,
    } = parsed.data;

    const isDiscountCodeExist = await prisma.discount_codes.findUnique({
      where: {
        discountCode,
      },
    });
    if (isDiscountCodeExist) {
      return next(
        new ValidationError(
          "Discount code already available please use a different code!",
        ),
      );
    }
    // Row 447: the eight-active-code cap lived only in the seller's page, so the
    // API accepted what the screen refused - the cap was a suggestion. It is
    // counted here with the same predicate the page counts with, over the same
    // rule the checkout refuses a code by (expired, or its uses spent), so the
    // number the seller is shown and the number the server enforces cannot
    // disagree.
    //
    // Read before the create, so this is a limit on a seller acting one at a
    // time, not on a burst: two creates that overlap both read the same count and
    // both create, and the unique index on discountCode only answers the same code
    // sent twice, not eight different ones sent at once. So the cap this enforces
    // is the one the page enforces - it is no longer a suggestion the API ignores
    // - and the burst is a separate defect with its own row, because closing it
    // needs a counter that is incremented atomically and recomputed when a code
    // expires or is spent, which is a design rather than this fix.
    // The read is narrowed to the codes that could still be live: an expiry in
    // the past is not active under the same predicate the count uses, so it is
    // filtered at the store rather than counted and then discarded. It cannot be
    // a count(): "its uses are spent" compares usedCount against maxUses, which
    // Prisma cannot express as a filter, so the liveness rule has to run over
    // four fields of the rows that survive the expiry filter.
    const existingCodes = await prisma.discount_codes.findMany({
      where: {
        sellerId: req.seller.id,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      select: { discountType: true, expiresAt: true, maxUses: true, usedCount: true },
    });
    if (!canCreateDiscountCode(existingCodes)) {
      return next(
        new ValidationError(
          `You can only create up to ${MAX_ACTIVE_DISCOUNT_CODES} discount codes.`,
        ),
      );
    }


    let discount_code;
    try {
      discount_code = await prisma.discount_codes.create({
        data: {
          public_name,
          discountType,
          discountValue,
          discountCode,
          ...(expiresAt ? { expiresAt } : {}),
          // Null means unlimited; the checkout reads these two fields.
          ...(maxUses ? { maxUses } : {}),
          ...(perUserLimit ? { perUserLimit } : {}),
          sellerId: req.seller.id,
        },
      });
    } catch (error: any) {
      // Two parallel creates can both pass the check above; the unique
      // constraint lets one through, and the other lands here.
      if (error?.code === "P2002") {
        return next(
          new ValidationError(
            "Discount code already available please use a different code!",
          ),
        );
      }
      throw error;
    }
    res.status(201).json({
      success: true,
      discount_code,
    });
  } catch (error) {
    return next(error);
  }
};

// get discount code
export const getDiscountCodes = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const discount_codes = await prisma.discount_codes.findMany({
      where: {
        sellerId: req.seller.id,
      },
    });
    res.status(200).json({
      success: true,
      discount_codes,
    });
  } catch (error) {
    return next(error);
  }
};

// delete discount code
export const deleteDiscountCode = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.seller) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const id = pathParam(req, "id");

    if (!/^[0-9a-fA-F]{24}$/.test(id)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid discount code id format" });
    }

    const sellerId = req.seller?.id;

    const discountCode = await prisma.discount_codes.findUnique({
      where: { id },
      select: { id: true, sellerId: true },
    });
    if (!discountCode) {
      return next(new NotFoundError("Discount code not found!"));
    }

    if (discountCode.sellerId !== sellerId) {
      return next(new ForbiddenError("Unauthorized access!"));
    }

    await prisma.discount_codes.delete({ where: { id } });

    return res
      .status(200)
      .json({ message: "Discount code successfully deleted" });
  } catch (error) {
    return next(error);
  }
};

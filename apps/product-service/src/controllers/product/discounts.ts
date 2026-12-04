import { ForbiddenError, NotFoundError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { sendZodValidationError } from "@packages/libs/validation/zodValidation";
import { NextFunction, Response } from "express";
import { createDiscountCodesSchema } from "../../schemas/product.schemas";
import { pathParam } from "@packages/middleware/params";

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

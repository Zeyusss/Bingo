import { ForbiddenError, NotFoundError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { sendZodValidationError } from "@packages/libs/validation/zodValidation";
import { NextFunction, Response } from "express";
import { createDiscountCodesSchema } from "../../schemas/product.schemas";
import { pathParam } from "@packages/middleware/params";
import {
  releaseDiscountCodeClaim,
  takeDiscountCodeClaim,
} from "../../utils/discount-code-claim";
import {
  MAX_ACTIVE_DISCOUNT_CODES,
  canCreateDiscountCode,
  discountCodeCapMessage,
  summarizeDiscountCodes,
} from "@packages/utils/discount-code";

const logger = createLogger("product-service");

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
    // The count and the create happen under the seller's claim, because a read
    // before the create is not a limit: two creates that overlap would both read
    // the same count and both create, and the unique index on discountCode only
    // answers the same code sent twice, not eight different ones sent at once.
    // The claim is a row keyed uniquely on the seller, so the second concurrent
    // create cannot take it; it refuses instead of counting a number that is
    // about to change. It is not a counter - the codes collection stays the only
    // place that says how many codes are active, so the two cannot drift.
    // The read is narrowed to the codes that could still be live: an expiry in
    // the past is not active under the same predicate the count uses, so it is
    // filtered at the store rather than counted and then discarded. It cannot be
    // a count(): "its uses are spent" compares usedCount against maxUses, which
    // Prisma cannot express as a filter, so the liveness rule has to run over
    // four fields of the rows that survive the expiry filter.
    const claim = await takeDiscountCodeClaim(req.seller.id);
    if (!claim) {
      // Held by a create for this same shop that has not finished. Refusing is
      // the point: the count the other request is about to change is not one
      // this request may read and act on.
      return next(
        new ValidationError(
          "Another discount code is being saved for this shop right now. Please try again in a moment.",
        ),
      );
    }

    // The count the cap is decided on, read at two points: before the create and
    // again after it. One read, so the two questions cannot drift apart.
    const liveCodes = () =>
      prisma.discount_codes.findMany({
        where: {
          sellerId: req.seller.id,
          // A code with no expiry is the normal case: the create omits the
          // field, so it is absent rather than null. Both spellings are listed,
          // and the isSet arm is what makes the null arm safe to write - a bare
          // null on an optional field matches a stored null and no absent field,
          // which is the trap unset() exists for.
          OR: [
            { expiresAt: { isSet: false } },
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
        select: { discountType: true, expiresAt: true, maxUses: true, usedCount: true },
      });

    let discount_code;
    try {
      if (!canCreateDiscountCode(await liveCodes())) {
        return next(
          new ValidationError(
            discountCodeCapMessage(),
          ),
        );
      }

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
        // The same code sent twice lands here; the unique index answers it.
        if (error?.code === "P2002") {
          return next(
            new ValidationError(
              "Discount code already available please use a different code!",
            ),
          );
        }
        throw error;
      }

      // Row 447, the half the lease cannot cover. The claim is a lease, so a
      // create that outlives it can still land after a later request took the
      // claim and counted a shop that did not have this code yet - both creates
      // succeed and the shop ends at nine, which is the same burst, just slower.
      // Counting again here is what makes the cap hold whatever the lease does,
      // instead of the lease having to be long enough to guess how slow a create
      // can be, and it also covers two claims both getting in, which the unique
      // index is supposed to prevent and the cap should not rely on.
      //
      // Over the cap, not at it: the code just created is one of the codes this
      // count returns, so eight is the seller's eighth and correct, while nine is
      // this create having gone past it - and the code it just wrote is the one
      // that has to come back out.
      if (summarizeDiscountCodes(await liveCodes()).activeCodes > MAX_ACTIVE_DISCOUNT_CODES) {
        await prisma.discount_codes.deleteMany({ where: { id: discount_code.id } });
        return next(
          new ValidationError(
            discountCodeCapMessage(),
          ),
        );
      }
    } finally {
      // Released whichever way the create went, so a refused or failed create
      // does not leave the seller locked out until the claim goes stale.
      //
      // A release that throws must not reach the seller as a failed create: this
      // runs before the 201 is sent, so an error here would report a code that is
      // written as a failure, and the retry would then be told the code already
      // exists. The claim goes stale on its own, so a logged failure costs the
      // seller one lease at worst - which is the same path a crash leaves.
      try {
        await releaseDiscountCodeClaim(req.seller.id, claim);
      } catch (error: any) {
        logger.error(
          `Could not release the discount code claim of seller ${req.seller.id}: ${error?.message || error}`,
        );
      }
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
      select: { id: true, sellerId: true, discountCode: true },
    });
    if (!discountCode) {
      return next(new NotFoundError("Discount code not found!"));
    }

    if (discountCode.sellerId !== sellerId) {
      return next(new ForbiddenError("Unauthorized access!"));
    }

    // Counted before the row goes, so the line below can say what the delete
    // leaves behind. Redemption rows, buyer allowances and claim rows all point
    // at this id, and none of them is removed with it: the same code text can be
    // created again as a new row, and every buyer then starts with no allowance
    // for it. Nothing here refuses or changes the delete - this is the record the
    // next "why can this buyer use the code again" is answered from.
    //
    // Claim rows, not live claims: the count is every claim row for this id,
    // expired and unswept included, because that is what the per-user limit
    // counts. An expiry filter here would understate what the buyer still holds.
    //
    // The three counts are a snapshot, not a guarantee. They are read outside the
    // delete's own statement, so a redemption that lands between the read and the
    // delete is not in the line. The row it writes outlives the coupon either
    // way, so the ledger stays intact and the line is a little low at worst;
    // nothing should reconcile from it.
    const [redemptions, allowances, claimRows] = await Promise.all([
      prisma.coupon_redemptions.count({ where: { couponId: id } }),
      prisma.coupon_user_usage.count({ where: { couponId: id } }),
      prisma.coupon_claims.count({ where: { couponId: id } }),
    ]);

    await prisma.discount_codes.delete({ where: { id } });

    if (redemptions > 0 || allowances > 0 || claimRows > 0) {
      logger.info(
        `Discount code ${discountCode.discountCode} (${id}) deleted for seller ${sellerId}; left behind: redemption rows ${redemptions}, buyer allowances ${allowances}, claim rows ${claimRows}, all pointing at an id that no longer exists.`,
      );
    }

    return res
      .status(200)
      .json({ message: "Discount code successfully deleted" });
  } catch (error) {
    return next(error);
  }
};

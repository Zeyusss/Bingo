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
      // A retired code that kept its text is found here, and the sentence already says
      // what the seller needs: the code is not available. Why it is not available is
      // the delete route's story to tell - its response and its log line both name the
      // orders - so this route does not add a second sentence or a read to work out
      // which kind of collision this was.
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
          // A deactivated code is not an active one: its row survives only so the
          // redemption rows that point at it keep meaning something, and counting
          // it here would spend one of the seller's eight on a code they deleted.
          AND: [
            { OR: [{ deactivatedAt: { isSet: false } }, { deactivatedAt: null }] },
            // A code with no expiry is the normal case: the create omits the
            // field, so it is absent rather than null. Both spellings are listed,
            // and the isSet arm is what makes the null arm safe to write - a bare
            // null on an optional field matches a stored null and no absent field,
            // which is the trap unset() exists for.
            {
              OR: [
                { expiresAt: { isSet: false } },
                { expiresAt: null },
                { expiresAt: { gt: new Date() } },
              ],
            },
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
        // A deactivated code is gone as far as the seller is concerned: it does
        // not work, it does not count against the active-code cap, and its row
        // exists only so the rows that point at it keep meaning something. Both
        // spellings are listed because a row written before the field existed has
        // it absent, and a bare null matches a stored null and no absent field.
        OR: [{ deactivatedAt: { isSet: false } }, { deactivatedAt: null }],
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

    // Counted before the row goes, because the count decides which of the two
    // deletes this is. Redemption rows, buyer allowances and claim rows all point
    // at this id, and none of them is removed with it. When there are none, the
    // row goes: nothing refers to it and there is nothing to keep.
    //
    // The fourth count is orders that still carry the code's text. The other three
    // are written by a checkout or a completion; an order holds the text from the
    // moment it is placed, and the claim behind it is released when its session
    // ends - the lifecycle cron does exactly that when it abandons a
    // pending_payment order (order-lifecycle.job.ts:229) - while a completion's
    // redemption row only lands later, if it lands at all. So an abandoned order
    // can be the only thing that names a code while all three counts above are
    // zero, and the row was hard-deleted underneath it.
    //
    // It buys two things and no more: the row an order still names survives, and
    // its string stays out of circulation. Keeping the row alone would not be
    // enough - the soft arm below used to release the text, and the screens
    // resolve a code BY TEXT (orders.ts:4257), so a released string could be
    // created again as a new code and every old order would then render that new
    // code's terms. So when orders still name the code, the text is not released
    // either, and the unique index refuses the re-creation. The seller is told why
    // on the create route rather than meeting a duplicate-key error.
    //
    // The cost, named where the code is: a seller cannot reuse a string while any
    // order still names it. That is the correct consequence while the order
    // screens resolve by text, and reading the coupon by an id stored on the order
    // is what would lift it.
    //
    // When there are some, the row stays and is deactivated instead - marked, and
    // its text released so the seller can run the same campaign again as a new
    // row. Deleting it outright left every one of those rows pointing at an id
    // that no longer exists, and the two ways of naming a coupon then disagreed:
    // the counter is written by id and the cancel path decremented by text, so a
    // cancel for the old code landed on whichever new row had taken its text.
    // Keeping the row means the id keeps resolving and the text can be rebound
    // without anything crossing over.
    //
    // Claim rows, not live claims: the count is every claim row for this id,
    // expired and unswept included, because that is what the per-user limit
    // counts. An expiry filter here would understate what the buyer still holds.
    //
    // The three counts are a snapshot, not a guarantee. They are read outside the
    // write, so a redemption that lands between the read and the write is not in
    // the line. The row it writes outlives the coupon either way, so the ledger
    // stays intact and the line is a little low at worst; nothing should
    // reconcile from it.
    const [redemptions, allowances, claimRows, ordersHoldingText] = await Promise.all([
      prisma.coupon_redemptions.count({ where: { couponId: id } }),
      prisma.coupon_user_usage.count({ where: { couponId: id } }),
      prisma.coupon_claims.count({ where: { couponId: id } }),
      prisma.orders.count({ where: { couponCode: discountCode.discountCode } }),
    ]);

    if (redemptions > 0 || allowances > 0 || claimRows > 0 || ordersHoldingText > 0) {
      // Deactivated, not deleted. The row stays so the redemption rows, allowances
      // and claims that point at this id keep meaning something.
      //
      // The text is released only when no order names it: releasing it is what lets
      // the seller run the same code again as a new row with its own allowance, and
      // that is what deleting one and starting another means. When an order still
      // names the text, releasing it is exactly the harm - the screens resolve by
      // text, so the released string would come back as a new code and the old
      // order would render the new code's terms. The text stays, and the unique
      // index then refuses the re-creation; the create route says why.
      let released: string | null = null;
      let deactivated = false;
      if (ordersHoldingText > 0) {
        await prisma.discount_codes.update({
          where: { id },
          data: { deactivatedAt: new Date() },
        });
        deactivated = true;
      } else {
        // The prefix is not something the create screen produces, and the id keeps
        // it unique; the second attempt is there for the one case it could collide,
        // a seller who typed this exact string as a code of their own.
        let attemptText = `deleted:${id}`;
        for (const attempt of [attemptText, `${attemptText}:${Date.now()}`]) {
          attemptText = attempt;
          try {
            await prisma.discount_codes.update({
              where: { id },
              data: { deactivatedAt: new Date(), discountCode: attemptText },
            });
            released = attemptText;
            deactivated = true;
            break;
          } catch (error: any) {
            if (error?.code !== "P2002") throw error;
          }
        }
      }
      if (!deactivated) {
        return next(
          new ValidationError(
            "Discount code could not be retired because its text is held by another code. Try again.",
          ),
        );
      }
      logger.info(
        `Discount code ${discountCode.discountCode} (${id}) deactivated for seller ${sellerId}, text ${released ? `released as ${released}` : `kept because ${ordersHoldingText} order(s) still name it`}; kept: redemption rows ${redemptions}, buyer allowances ${allowances}, claim rows ${claimRows} pointing at it, and ${ordersHoldingText} order(s) still naming its text.`,
      );
      return res.status(200).json({
        message:
          "Discount code deleted. It stops working now, and orders that already used it keep their discount.",
      });
    }

    await prisma.discount_codes.delete({ where: { id } });

    return res
      .status(200)
      .json({ message: "Discount code successfully deleted" });
  } catch (error) {
    return next(error);
  }
};

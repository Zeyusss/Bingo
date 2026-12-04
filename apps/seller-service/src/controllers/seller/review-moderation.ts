import { NextFunction, Response } from "express";
import { AuthError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { isReviewType } from "@packages/libs/reviews/moderation";
import { unset } from "@packages/libs/mongo/unset";

// A seller reporting a review on their own shop, or on a product in it.
//
// The report does not hide the review: it stays visible and counted until an
// admin acts on it. Reporting only records the seller's reason and puts the
// review in the admin queue, so a seller cannot bury criticism by reporting it.
export const reportReview = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { reviewId, reviewType, reason } = req.body ?? {};

    if (!req.seller?.id) {
      return next(new AuthError("Only a signed-in seller can report a review."));
    }

    if (typeof reviewId !== "string" || !/^[0-9a-fA-F]{24}$/.test(reviewId)) {
      return next(new ValidationError("Invalid review id."));
    }

    if (!isReviewType(reviewType)) {
      return next(new ValidationError("Review type must be 'product' or 'shop'."));
    }

    if (typeof reason !== "string" || !reason.trim()) {
      return next(new ValidationError("A reason is required to report a review."));
    }
    if (reason.length > 500) {
      return next(new ValidationError("The reason is too long (500 characters max)."));
    }

    let shopId: string | null = null;

    if (reviewType === "product") {
      const review = await prisma.productReviews.findUnique({
        where: { id: reviewId },
        select: { id: true, products: { select: { shopId: true } } },
      });
      shopId = review?.products?.shopId ?? null;
    } else {
      const review = await prisma.shopReviws.findUnique({
        where: { id: reviewId },
        select: { id: true, shopsId: true },
      });
      shopId = review?.shopsId ?? null;
    }

    if (!shopId) {
      return next(new ValidationError("Review not found."));
    }

    // The review has to be on this seller's own shop.
    const shop = await prisma.shops.findFirst({
      where: { id: shopId, sellerId: req.seller.id },
      select: { id: true },
    });

    if (!shop) {
      return next(
        new ValidationError("You can only report reviews on your own shop."),
      );
    }

    // Reporting twice does not queue it twice: the admin sees one open report.
    const open = await prisma.reviewReports.findFirst({
      where: { reviewId, reviewType, AND: [unset("resolvedAt")] },
      select: { id: true },
    });

    if (open) {
      return res.status(200).json({
        success: true,
        report: open,
        message: "This review is already with an admin.",
      });
    }

    const report = await prisma.reviewReports.create({
      data: {
        reviewId,
        reviewType,
        shopId,
        sellerId: req.seller.id,
        reason: reason.trim(),
      },
    });

    // Put it in front of an admin rather than leaving it to be found.
    try {
      const admins = await prisma.users.findMany({
        where: { role: "admin" },
        select: { id: true },
      });
      for (const admin of admins) {
        await prisma.notifications.create({
          data: {
            title: "A seller reported a review",
            message: `A seller reported a ${reviewType} review: ${reason.trim()}`,
            creatorId: req.seller.id,
            receiverId: admin.id,
            redirect_link: "/dashboard/reviews",
          },
        });
      }
    } catch (notifyError) {
      // The report is recorded; a notification outage must not fail the request.
      console.error("Failed to notify admins about a review report:", notifyError);
    }

    return res.status(201).json({ success: true, report });
  } catch (error) {
    return next(error);
  }
};

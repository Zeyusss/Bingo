import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import { ValidationError } from "@packages/error-handler";
import { auditAdminAction } from "../../utils/admin-audit";
import {
  isReviewType,
  type ReviewType,
} from "@packages/libs/reviews/moderation";
import {
  recalculateProductRating,
  recalculateShopRating,
} from "@packages/libs/ratings/standing-reviews";
import { unset } from "@packages/libs/mongo/unset";

const ratingRefreshFor = async (
  reviewType: ReviewType,
  targetId: string | null | undefined,
) => {
  if (!targetId) return;
  if (reviewType === "product") {
    await recalculateProductRating(prisma, targetId);
  } else {
    await recalculateShopRating(prisma, targetId);
  }
};

// The admin queue: every report a seller filed that no admin has acted on yet,
// with the review text, the product or shop it is about, and the seller's
// reason. Reported reviews stay public and counted until an admin decides.
export const getReportedReviews = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;
    const showResolved = req.query.showResolved === "true";

    const where = showResolved ? {} : { AND: [unset("resolvedAt")] };

    const [reports, total] = await Promise.all([
      prisma.reviewReports.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
      }),
      prisma.reviewReports.count({ where }),
    ]);

    // Two tables, so the reviews are fetched per type in one query each.
    const productIds = reports.filter((r: any) => r.reviewType === "product").map((r: any) => r.reviewId);
    const shopReviewIds = reports.filter((r: any) => r.reviewType === "shop").map((r: any) => r.reviewId);

    const [productReviews, shopReviews] = await Promise.all([
      productIds.length
        ? prisma.productReviews.findMany({
            where: { id: { in: productIds } },
            include: {
              user: { select: { id: true, name: true } },
              products: { select: { id: true, title: true, slug: true, shopId: true } },
            },
          })
        : Promise.resolve([]),
      shopReviewIds.length
        ? prisma.shopReviws.findMany({
            where: { id: { in: shopReviewIds } },
            include: {
              user: { select: { id: true, name: true } },
              shops: { select: { id: true, name: true } },
            },
          })
        : Promise.resolve([]),
    ]);

    const byId = new Map<string, any>();
    for (const review of productReviews) byId.set(review.id, review);
    for (const review of shopReviews) byId.set(review.id, review);

    res.status(200).json({
      success: true,
      data: reports.map((report: any) => ({
        ...report,
        review: byId.get(report.reviewId) ?? null,
        // A report whose review no longer exists is dead weight; say so.
        reviewMissing: !byId.has(report.reviewId),
      })),
      meta: {
        total,
        currentPage: page,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return next(error);
  }
};

const loadReview = async (reviewId: string, reviewType: ReviewType) => {
  if (reviewType === "product") {
    return prisma.productReviews.findUnique({
      where: { id: reviewId },
      select: {
        id: true,
        rating: true,
        reviews: true,
        hidden: true,
        productsId: true,
        products: { select: { title: true, shopId: true } },
      },
    });
  }
  return prisma.shopReviws.findUnique({
    where: { id: reviewId },
    select: {
      id: true,
      rating: true,
      reviews: true,
      hidden: true,
      shopsId: true,
      shops: { select: { name: true } },
    },
  });
};

const resolveReports = async (
  reviewId: string,
  reviewType: ReviewType,
  action: "hidden" | "deleted",
) => {
  await prisma.reviewReports.updateMany({
    where: { reviewId, reviewType, AND: [unset("resolvedAt")] },
    data: { resolvedAt: new Date(), resolvedAction: action },
  });
};

// Hiding is the default answer to a reported review that breaks policy: the
// review leaves the public list and the rating, but stays in the database and
// stays visible to an admin, with the reason recorded.
export const hideReview = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { reviewId, reviewType, reason } = req.body ?? {};

    if (typeof reviewId !== "string" || !/^[0-9a-fA-F]{24}$/.test(reviewId)) {
      return next(new ValidationError("Invalid review id."));
    }
    if (!isReviewType(reviewType)) {
      return next(new ValidationError("Review type must be 'product' or 'shop'."));
    }
    if (typeof reason !== "string" || !reason.trim()) {
      return next(new ValidationError("A reason is required to hide a review."));
    }
    if (reason.length > 500) {
      return next(new ValidationError("The reason is too long (500 characters max)."));
    }

    const review: any = await loadReview(reviewId, reviewType);
    if (!review) {
      return next(new ValidationError("Review not found."));
    }

    const hidden = { hidden: true, hiddenAt: new Date(), hiddenReason: reason.trim() };
    if (reviewType === "product") {
      await prisma.productReviews.update({ where: { id: reviewId }, data: hidden });
    } else {
      await prisma.shopReviws.update({ where: { id: reviewId }, data: hidden });
    }

    await resolveReports(reviewId, reviewType, "hidden");
    await ratingRefreshFor(
      reviewType,
      reviewType === "product" ? review.productsId : review.shopsId,
    );

    await auditAdminAction(
      req,
      "review.hide",
      {
        type: "review",
        id: reviewId,
        label:
          reviewType === "product"
            ? `product review on ${review.products?.title ?? "a product"}`
            : `shop review on ${review.shops?.name ?? "a shop"}`,
      },
      { reviewType, reason: reason.trim(), rating: review.rating },
    );

    res.status(200).json({
      success: true,
      message: "Review hidden. It no longer counts towards the rating.",
    });
  } catch (error) {
    return next(error);
  }
};

// Deleting is the heavier answer, for reviews that should not exist at all.
export const deleteReviewAsAdmin = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { reviewId, reviewType, reason } = req.body ?? {};

    if (typeof reviewId !== "string" || !/^[0-9a-fA-F]{24}$/.test(reviewId)) {
      return next(new ValidationError("Invalid review id."));
    }
    if (!isReviewType(reviewType)) {
      return next(new ValidationError("Review type must be 'product' or 'shop'."));
    }
    if (typeof reason !== "string" || !reason.trim()) {
      return next(new ValidationError("A reason is required to delete a review."));
    }
    if (reason.length > 500) {
      return next(new ValidationError("The reason is too long (500 characters max)."));
    }

    const review: any = await loadReview(reviewId, reviewType);
    if (!review) {
      return next(new ValidationError("Review not found."));
    }

    if (reviewType === "product") {
      await prisma.productReviews.delete({ where: { id: reviewId } });
    } else {
      await prisma.shopReviws.delete({ where: { id: reviewId } });
    }

    await resolveReports(reviewId, reviewType, "deleted");
    await ratingRefreshFor(
      reviewType,
      reviewType === "product" ? review.productsId : review.shopsId,
    );

    await auditAdminAction(
      req,
      "review.delete",
      {
        type: "review",
        id: reviewId,
        label:
          reviewType === "product"
            ? `product review on ${review.products?.title ?? "a product"}`
            : `shop review on ${review.shops?.name ?? "a shop"}`,
      },
      {
        reviewType,
        reason: reason.trim(),
        rating: review.rating,
        // The text is gone after this, so the audit keeps what it said.
        text: review.reviews ?? null,
      },
    );

    res.status(200).json({ success: true, message: "Review deleted." });
  } catch (error) {
    return next(error);
  }
};

// The public list excludes hidden reviews; this is the admin's own view.
export const getHiddenReviews = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;

    const [productReviews, shopReviews] = await Promise.all([
      prisma.productReviews.findMany({
        where: { hidden: true },
        skip,
        take: limit,
        orderBy: { hiddenAt: "desc" },
        include: { products: { select: { id: true, title: true, slug: true } } },
      }),
      prisma.shopReviws.findMany({
        where: { hidden: true },
        skip,
        take: limit,
        orderBy: { hiddenAt: "desc" },
        include: { shops: { select: { id: true, name: true } } },
      }),
    ]);

    res.status(200).json({
      success: true,
      data: [
        ...productReviews.map((review: any) => ({ ...review, reviewType: "product" })),
        ...shopReviews.map((review: any) => ({ ...review, reviewType: "shop" })),
      ],
    });
  } catch (error) {
    return next(error);
  }
};

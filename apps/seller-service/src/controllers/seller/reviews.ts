import { NextFunction, Request, Response } from "express";
import { AuthError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { stringKeyedOrderIdsFor, withBothTypeScope } from "@packages/utils/shop-scoped-orders";
import {
  STANDING_ORDER_WHERE,
  recalculateShopRating,
} from "@packages/libs/ratings/standing-reviews";
import { PUBLIC_REVIEW_WHERE } from "@packages/libs/reviews/moderation";
import { pathParam } from "@packages/middleware/params";
import { maskDeletedAuthors } from "@packages/utils/mask-deleted-author";

// create review for shop
export const createShopReview = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { shopId, rating, reviews } = req.body;

    // a rating of 0 is a wrong rating, not a missing one: it gets the range message below
    if (!shopId || rating === undefined || rating === null || rating === "" || !reviews) {
      return next(
        new ValidationError("Shop ID, rating, and review are required!")
      );
    }

    if (!req.user?.id) {
      return next(
        new AuthError("Only authenticated users can create reviews.")
      );
    }

    if (typeof reviews !== "string" || !reviews.trim()) {
      return next(new ValidationError("Review text is required!"));
    }
    if (reviews.length > 2000) {
      return next(new ValidationError("Review is too long (2000 characters max)."));
    }

    if (typeof shopId !== "string" || !/^[0-9a-fA-F]{24}$/.test(shopId)) {
      return next(new ValidationError("Invalid shop id"));
    }

    const ratingValue = typeof rating === "number" ? rating : parseFloat(rating);
    if (!Number.isFinite(ratingValue) || ratingValue < 1 || ratingValue > 5) {
      return next(new ValidationError("Rating must be a number between 1 and 5."));
    }

    const shop = await prisma.shops.findUnique({
      where: { id: shopId },
      select: { sellerId: true, sellers: { select: { email: true } } },
    });

    if (!shop) {
      return next(new ValidationError("Shop not found."));
    }

    // sellers and users live in different tables, so compare the people by email
    if (
      shop.sellers?.email &&
      req.user.email &&
      shop.sellers.email.toLowerCase() === String(req.user.email).toLowerCase()
    ) {
      return next(new ValidationError("You cannot review your own shop."));
    }

    // Same rule as product reviews: a delivered order, and one that still
    // stands. A refunded or disputed order does not earn a shop review.
    // `orders.userId` is `String @db.ObjectId`, so this typed filter cannot match a buyer whose
    // order holds their id as a plain string - and the answer is not a display detail: the buyer is
    // told they have not taken delivery, and cannot leave the review they earned. The `shopId` arm
    // beside it is the same class and is deliberately left as it is: which buyers may review a shop
    // whose orders are string-keyed is a behaviour change that needs its own measurement, not one
    // riding silently on this cut.
    const stringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", req.user.id);
    const hasPurchased = await prisma.orders.findFirst({
      where: withBothTypeScope(
        { shopId, ...STANDING_ORDER_WHERE },
        "userId",
        req.user.id,
        stringKeyedIds,
      ),
    });

    if (!hasPurchased) {
      return next(
        new ValidationError(
          "You can review a shop once you have taken delivery from it."
        )
      );
    }

    const existingReview = await prisma.shopReviws.findFirst({
      where: {
        userId: req.user.id,
        shopsId: shopId,
      },
    });

    if (existingReview) {
      return next(new ValidationError("You have already reviewed this shop."));
    }
    const review = await prisma.shopReviws.create({
      data: {
        userId: req.user.id,
        shopsId: shopId,
        rating: ratingValue,
        reviews: reviews.trim(),
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatar: true,
          },
        },
      },
    });

    // Two requests can pass the already-reviewed check together and both
    // create a review; keep the older one so the pair converges on a single
    // review before the average below is computed.
    const twin = await prisma.shopReviws.findFirst({
      where: { userId: req.user.id, shopsId: shopId, id: { not: review.id } },
      orderBy: { createdAt: "asc" },
    });
    if (
      twin &&
      (twin.createdAt < review.createdAt ||
        (twin.createdAt.getTime() === review.createdAt.getTime() &&
          twin.id < review.id))
    ) {
      await prisma.shopReviws.delete({ where: { id: review.id } });
      return next(new ValidationError("You have already reviewed this shop."));
    }

    // Only the reviews that still count: a review on an order that was since
    // cancelled, refunded or disputed is not part of the shop's rating.
    await recalculateShopRating(prisma, shopId);

    res.status(201).json({
      success: true,
      review,
      message: "Review created successfully!",
    });
  } catch (error) {
    return next(error);
  }
};

// get shop reviews
export const getShopReviews = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 10));
const skip = (page - 1) * limit;

    if (!/^[0-9a-fA-F]{24}$/.test(pathParam(req, "id"))) {
      return res.status(400).json({ status: "error", message: "Invalid shop id format" });
    }

    const [reviews, total] = await Promise.all([
       prisma.shopReviws.findMany({
         // Hidden by an admin: off the page, still on record.
         where: { shopsId: pathParam(req, "id"), ...PUBLIC_REVIEW_WHERE },
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        // An explicit shape, the one the product page's review read uses: the review
        // row carries the moderation fields and the reviewer's id, and `avatar: true`
        // returned the whole images row - whose userId is the reviewer's account id,
        // so dropping `id` from the user select alone would not have been enough.
        // Neither belongs in a public read (rows 1316, 1319).
        select: {
          id: true,
          rating: true,
          reviews: true,
          createdAt: true,
          user: {
            select: {
              name: true,
              avatar: { select: { url: true } },
              isDeleted: true,
            },
          },
        },
      }),
      prisma.shopReviws.count({
        where: { shopsId: pathParam(req, "id"), ...PUBLIC_REVIEW_WHERE },
      }),
    ]);

    res.status(200).json({
      success: true,
      // A deleted account is not named on a shop's review list (row 1319).
      reviews: maskDeletedAuthors(reviews),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return next(error);
  }
};

// delete review
export const deleteShopReview = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { reviewId } = req.body;

    if (!reviewId) {
      return next(new ValidationError("Review ID is required!"));
    }

    if (typeof reviewId !== "string" || !/^[0-9a-fA-F]{24}$/.test(reviewId)) {
      return next(new ValidationError("Invalid review id"));
    }

    if (!req.user?.id) {
      return next(
        new AuthError("Only authenticated users can delete reviews.")
      );
    }

    const review = await prisma.shopReviws.findFirst({
      where: {
        id: reviewId,
        userId: req.user.id,
      },
    });

    if (!review) {
      return next(
        new ValidationError(
          "Review not found or you don't have permission to delete it."
        )
      );
    }

    await prisma.shopReviws.delete({
      where: { id: reviewId },
    });

    await recalculateShopRating(prisma, review.shopsId);

    res.status(200).json({
      success: true,
      message: "Review deleted successfully!",
    });
  } catch (error) {
    return next(error);
  }
};

// get user's review for a shop
export const getUserReview = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const shopId = pathParam(req, "id");

    if (!req.user?.id) {
      return res.status(200).json({
        success: true,
        userReview: null,
      });
    }

    const userReview = await prisma.shopReviws.findFirst({
      where: {
        shopsId: shopId,
        userId: req.user.id,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatar: true,
          },
        },
      },
    });

    res.status(200).json({
      success: true,
      userReview,
    });
  } catch (error) {
    return next(error);
  }
};

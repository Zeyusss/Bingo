import { NextFunction, Request, Response } from "express";
import { AuthError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";

// create review for shop
export const createShopReview = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { shopId, rating, reviews } = req.body;

    if (!shopId || !rating || !reviews) {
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

    const hasPurchased = await prisma.orders.findFirst({
      where: {
        shopId,
        userId: req.user.id,
        status: "Paid",
      },
    });

    if (!hasPurchased) {
      return next(
        new ValidationError("You can only review shops you have purchased from.")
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

    const agg = await prisma.shopReviws.aggregate({
      where: { shopsId: shopId },
      _avg: { rating: true },
      _count: { rating: true },
    });
    const averageRating = agg._count.rating > 0 ? (agg._avg.rating ?? 0) : 0;

    await prisma.shops.update({
      where: { id: shopId },
      data: { ratings: averageRating },
    });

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

    if (!/^[0-9a-fA-F]{24}$/.test(req.params.id)) {
      return res.status(400).json({ status: "error", message: "Invalid shop id format" });
    }

    const [reviews, total] = await Promise.all([
       prisma.shopReviws.findMany({
         where: { shopsId: req.params.id },
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              avatar: true,
            },
          },
        },
      }),
      prisma.shopReviws.count({
        where: { shopsId: req.params.id },
      }),
    ]);

    res.status(200).json({
      success: true,
      reviews,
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

    const agg = await prisma.shopReviws.aggregate({
      where: { shopsId: review.shopsId },
      _avg: { rating: true },
      _count: { rating: true },
    });
    const averageRating = agg._count.rating > 0 ? (agg._avg.rating ?? 0) : 0;

    await prisma.shops.update({
      where: { id: review.shopsId },
      data: { ratings: averageRating },
    });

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
    const shopId = req.params.id;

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

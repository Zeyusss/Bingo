import { AuthError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { NextFunction, Request, Response } from "express";
import { recalculateProductRating } from "../../utils/ratings/recalculateProductRating";
import { STANDING_ORDER_WHERE } from "@packages/libs/ratings/standing-reviews";
import { PUBLIC_REVIEW_WHERE } from "@packages/libs/reviews/moderation";
import { maskDeletedAuthors } from "@packages/utils/mask-deleted-author";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { pathParam } from "@packages/middleware/params";
import { visibleShopIds } from "../../utils/shop-visibility";

export const getProductReviews = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 10));
    const skip = (page - 1) * limit;

    if (!/^[0-9a-fA-F]{24}$/.test(pathParam(req, "id"))) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid product id format" });
    }

    // A review list for a product that does not exist, or was deleted, is a
    // 404: orphaned reviews must not stay readable on a page for a product
    // that is gone.
    // A product's reviews are public only while the product is public: a Draft
    // product, or one in a shop the public cannot see, answers 404 here, the
    // same answer getProductDetails gives.
    const product = await prisma.products.findFirst({
      where: withProductNotDeleted({
        id: pathParam(req, "id"),
        status: "Active",
        shopId: { in: await visibleShopIds() },
      }),
      select: { id: true },
    });
    if (!product) {
      return res.status(404).json({ status: "error", message: "Product not found" });
    }

    const [reviews, total] = await Promise.all([
      prisma.productReviews.findMany({
        // Hidden by an admin: off the page, still on record.
        where: { productsId: pathParam(req, "id"), ...PUBLIC_REVIEW_WHERE },
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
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
      prisma.productReviews.count({
        where: { productsId: pathParam(req, "id"), ...PUBLIC_REVIEW_WHERE },
      }),
    ]);

    res.status(200).json({
      success: true,
      // A deleted account is not named on a product page.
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

export const getUserProductReview = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const productsId = pathParam(req, "id");

    if (!/^[0-9a-fA-F]{24}$/.test(productsId)) {
      return next(new ValidationError("Invalid product id format"));
    }

    if (!req.user?.id) {
      return res.status(200).json({
        success: true,
        userReview: null,
      });
    }

    const userReview = await prisma.productReviews.findFirst({
      where: {
        productsId,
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

export const createProductReview = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { productId, rating, reviews } = req.body;

    if (!productId || !rating || !reviews) {
      return next(
        new ValidationError("Product ID, rating, and review are required!"),
      );
    }

    if (!/^[0-9a-fA-F]{24}$/.test(productId)) {
      return next(new ValidationError("Invalid product id format"));
    }

    if (typeof reviews !== "string" || !reviews.trim()) {
      return next(new ValidationError("Review text is required!"));
    }
    if (reviews.length > 2000) {
      return next(new ValidationError("Review is too long (2000 characters max)."));
    }

    const parsedRating = parseFloat(rating);
    if (isNaN(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return next(new ValidationError("Rating must be between 1 and 5."));
    }

    if (!req.user?.id) {
      return next(
        new AuthError("Only authenticated users can create reviews."),
      );
    }

    const product = await prisma.products.findUnique({
      where: { id: productId },
      select: {
        shopId: true,
        Shop: {
          select: { sellerId: true, sellers: { select: { email: true } } },
        },
      },
    });

    if (!product) {
      return next(new ValidationError("Product not found."));
    }

    // sellers and users live in different tables, so compare the people by email
    if (
      product.Shop?.sellers?.email &&
      req.user.email &&
      product.Shop.sellers.email.toLowerCase() === String(req.user.email).toLowerCase()
    ) {
      return next(new ValidationError("You cannot review your own product."));
    }

    // A review is written on a delivered order, not on a payment: the buyer has
    // to have the thing in hand. A paid order that never arrived is not a
    // purchase to rate yet, and one that was cancelled, refunded or disputed
    // does not count at all.
    const hasPurchased = await prisma.order_items.findFirst({
      where: {
        productId,
        order: {
          userId: req.user.id,
          ...STANDING_ORDER_WHERE,
        },
      },
    });

    if (!hasPurchased) {
      return next(
        new ValidationError(
          "You can review a product once its order has been delivered.",
        ),
      );
    }

    const existingReview = await prisma.productReviews.findFirst({
      where: {
        userId: req.user.id,
        productsId: productId,
      },
    });

    if (existingReview) {
      return next(
        new ValidationError("You have already reviewed this product."),
      );
    }

    let review;
    try {
      review = await prisma.productReviews.create({
        data: {
          userId: req.user.id,
          productsId: productId,
          rating: parsedRating,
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
    } catch (error: any) {
      // Two requests can pass the already-reviewed check together; the unique
      // constraint lets only one through, and the other lands here.
      if (error?.code === "P2002") {
        return next(
          new ValidationError("You have already reviewed this product."),
        );
      }
      throw error;
    }

    await recalculateProductRating(prisma, productId);

    res.status(201).json({
      success: true,
      review,
      message: "Review created successfully!",
    });
  } catch (error) {
    return next(error);
  }
};

export const deleteProductReview = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { reviewId } = req.body;

    if (!reviewId) {
      return next(new ValidationError("Review ID is required!"));
    }

    if (!/^[0-9a-fA-F]{24}$/.test(reviewId)) {
      return next(new ValidationError("Invalid review id format"));
    }

    if (!req.user?.id) {
      return next(
        new AuthError("Only authenticated users can delete reviews."),
      );
    }

    const review = await prisma.productReviews.findFirst({
      where: {
        id: reviewId,
        userId: req.user.id,
      },
    });

    if (!review) {
      return next(
        new ValidationError(
          "Review not found or you don't have permission to delete it.",
        ),
      );
    }

    await prisma.productReviews.delete({
      where: { id: reviewId },
    });

    await recalculateProductRating(prisma, review.productsId);

    res.status(200).json({
      success: true,
      message: "Review deleted successfully!",
    });
  } catch (error) {
    return next(error);
  }
};

import { AuthError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { NextFunction, Request, Response } from "express";
import { recalculateProductRating } from "../../utils/ratings/recalculateProductRating";
import { STANDING_ORDER_WHERE } from "@packages/libs/ratings/standing-reviews";
import { PUBLIC_REVIEW_WHERE } from "@packages/libs/reviews/moderation";
import {
  loggedDeliveryInstantOf,
  reviewWindowClosedForChange,
  reviewWindowClosedForNewReview,
  reviewWindowFor,
  type ReviewWindow,
} from "@packages/utils/review-window";
import { readOrderLog } from "@packages/utils/order-log-rows";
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

/**
 * The review windows behind this product for this buyer.
 *
 * Every delivered order of the product that still stands is a candidate, because a buyer who
 * bought the same thing twice may review inside the window of either purchase. The window itself
 * comes from `reviewWindowFor`, which reads the delivery date from the `deliveredAt` column first,
 * then the order's own log, then the buyer's confirmation, and answers "unknown" when none of them
 * dates the delivery - it does not guess one from `createdAt` or a status.
 *
 * The log is read only for the orders the columns do not date. Two thirds of the delivered orders
 * in the landing database carry no `deliveredAt`, so that is the common case rather than the edge,
 * and it is also why this is a second query rather than a join: the rows that do carry a date need
 * nothing from the log.
 */
const reviewWindowsFor = async (userId: string, productId: string) => {
  const rows = await prisma.order_items.findMany({
    where: {
      productId,
      order: {
        userId,
        ...STANDING_ORDER_WHERE,
      },
    },
    select: {
      order: {
        select: { id: true, deliveredAt: true, deliveryConfirmedAt: true },
      },
    },
  });

  // The column alone decides this. A confirmation is not a reason to skip the log: the window
  // prefers the log to the confirmation, so a row carrying a confirmation and no `deliveredAt`
  // still has to be asked, or the window is measured from the later record and both answers come
  // out wrong - a review accepted long after delivery, or one refused while it was still owed.
  const undated = (rows as any[])
    .filter((row) => !row?.order?.deliveredAt)
    .map((row) => row?.order?.id)
    .filter(Boolean);

  const eventsByOrder = new Map<string, any[]>();
  if (undated.length > 0) {
    // The log through the funnel every order-service reader uses, not a typed query of this app's
    // own. `order_events.orderId` is declared `@db.ObjectId` and holds both that and a plain
    // string, so a typed `findMany` compares against the ObjectId half only: an order whose
    // delivered event was written as a string had its review window computed without it, and the
    // window then answered from the confirmation column or not at all. Nothing throws - the read
    // simply returns fewer rows - which is why this is the one reader in the tree that had to be
    // found by reading rather than by a failure.
    const events = await readOrderLog(prisma as any, undated, { direction: "asc" });
    for (const event of events as any[]) {
      const key = String(event.orderId ?? "");
      const list = eventsByOrder.get(key) ?? [];
      list.push(event);
      eventsByOrder.set(key, list);
    }
  }

  return (rows as any[]).map((row) => {
    const order = row?.order ?? {};
    const window = reviewWindowFor({
      loggedDeliveredAt: loggedDeliveryInstantOf(eventsByOrder.get(String(order.id ?? "")) ?? []),
      deliveredAt: order.deliveredAt ?? null,
      deliveryConfirmedAt: order.deliveryConfirmedAt ?? null,
    });
    return { orderId: order.id ?? null, window };
  });
};

/** The last closing date among these windows, for a refusal that names the day it closed. */
const latestCloseOf = (windows: { window: ReviewWindow }[]): Date | null =>
  windows.reduce<Date | null>((latest, entry) => {
    const closes = entry.window.closesAt;
    if (!closes) return latest;
    return !latest || closes.getTime() > latest.getTime() ? closes : latest;
  }, null);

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

    // The window, so the page can say the day a review can no longer be changed instead of
    // offering a button the server will refuse. `open` is null when this buyer has no delivered
    // order of the product at all - nothing can be written yet, which is a different answer from
    // a window that has closed.
    const windows = await reviewWindowsFor(req.user.id, productsId);
    const anyOpen = windows.some((entry) => entry.window.open);

    res.status(200).json({
      success: true,
      userReview,
      reviewWindow: {
        open: windows.length === 0 ? null : anyOpen,
        closesAt: anyOpen
          ? windows.find((entry) => entry.window.open)?.window.closesAt ?? null
          : latestCloseOf(windows),
      },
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
    //
    // And it is written inside the window that order gives, which is the rule the buyer policy
    // states: a review can be left for REVIEW_WINDOW_DAYS from the delivery. A closed window is
    // refused here rather than accepted and flagged, because the sentence a buyer reads says the
    // window closes, and a review that arrives after it describes a purchase whose money question
    // is already settled.
    const windows = await reviewWindowsFor(req.user.id, productId);

    if (windows.length === 0) {
      return next(
        new ValidationError(
          "You can review a product once its order has been delivered.",
        ),
      );
    }

    if (!windows.some((entry) => entry.window.open)) {
      return next(
        new ValidationError(reviewWindowClosedForNewReview(latestCloseOf(windows))),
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

/**
 * Change a review in place.
 *
 * The buyer policy promises a review can be changed any number of times inside its window, and
 * until now the only way to do that was to delete the review and write it again: the same result
 * for the buyer, and nothing on the row that says the words changed. This keeps the row, its id
 * and its `createdAt`, so a seller reading a review that was rewritten sees one review rather than
 * a disappearance.
 *
 * The window is the create path's window. An edit after it is refused with the day it closed, for
 * the reason the decision gives: a review changed years later is a review a seller can ask for,
 * and it describes a version of the product nobody is selling.
 */
export const updateProductReview = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { reviewId, rating, reviews } = req.body;

    if (!reviewId) {
      return next(new ValidationError("Review ID is required!"));
    }

    if (!/^[0-9a-fA-F]{24}$/.test(reviewId)) {
      return next(new ValidationError("Invalid review id format"));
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
      return next(new AuthError("Only authenticated users can change reviews."));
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
          "Review not found or you don't have permission to change it.",
        ),
      );
    }

    const windows = await reviewWindowsFor(req.user.id, review.productsId);

    if (windows.length === 0) {
      return next(
        new ValidationError(
          "You can review a product once its order has been delivered.",
        ),
      );
    }

    if (!windows.some((entry) => entry.window.open)) {
      return next(new ValidationError(reviewWindowClosedForChange(latestCloseOf(windows))));
    }

    const updated = await prisma.productReviews.update({
      where: { id: reviewId },
      data: { rating: parsedRating, reviews: reviews.trim() },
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

    await recalculateProductRating(prisma, review.productsId);

    res.status(200).json({
      success: true,
      review: updated,
      message: "Review updated successfully!",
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

    // The same window the create path applies, for the same reason and one more: deleting and
    // re-posting is how a review is changed today, so a window that gates only the create would
    // leave the change path open for as long as the buyer likes. A delete offered after the
    // window and then irreversible would be the worse screen, so the refusal names the day.
    const windows = await reviewWindowsFor(req.user.id, review.productsId);

    if (windows.length > 0 && !windows.some((entry) => entry.window.open)) {
      return next(new ValidationError(reviewWindowClosedForChange(latestCloseOf(windows))));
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

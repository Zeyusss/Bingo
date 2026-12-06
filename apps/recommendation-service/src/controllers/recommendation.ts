import { recommendProducts } from "./../services/recommendationService";
import prisma from "@packages/libs/prisma";
import { NextFunction, Response } from "express";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { orderedImages } from "@packages/libs/mongo/images-order";
import { visibleShopIds } from "@packages/libs/mongo/shop-visibility";
import { inRankedOrder } from "../utils/rank-order";

// Cap on how many products one request scores, so a big catalog cannot make a
// recommendation request slow.
const MAX_PRODUCTS_TO_SCORE = 2000;

export const getRecommendedProducts = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user.id;

    // Row 372: a product is only public when its shop is. The homepage this
    // feeds is the buyer's, and every other public surface (the listings, the
    // search, the category counts) already filters the catalogue through
    // visibleShopIds - verified seller, not blocked, not deleted. Without it a
    // blocked or never-verified seller's products and shop name were served
    // here and hidden everywhere else, so clicking through landed on a shop
    // page that showed nothing.
    //
    // Read once per request and spread into every products query below, so a
    // shop blocked mid-request cannot be visible in one read and not the next.
    // The empty list matches no product, which is the honest answer when no
    // shop is public.
    const [userAnalytics, visibleShops] = await Promise.all([
      prisma.userAnalytics.findUnique({
        where: { userId },
        select: { actions: true, recommendations: true, lastTrained: true },
      }),
      visibleShopIds(),
    ]);

    const shopFilter = { shopId: { in: visibleShops } };

    // Row 371: the shelf that is offered when this buyer has nothing personal to
    // be shown - no analytics row, too little activity, every cached pick gone,
    // or a computation that produced no candidates. It used to exist only in the
    // low-activity branch, so the other three answered with an empty list and the
    // homepage told an engaged buyer they had not browsed yet.
    const newestActiveShelf = () =>
      prisma.products.findMany({
        where: withProductNotDeleted({ status: "Active", ...shopFilter }),
        include: { images: orderedImages, Shop: true },
        orderBy: { createdAt: "desc" },
        take: 10,
      });

    const now = new Date();

    if (!userAnalytics) {
      return res
        .status(200)
        .json({ success: true, recommendations: await newestActiveShelf() });
    }

    const actions = Array.isArray(userAnalytics.actions)
      ? (userAnalytics.actions as any[])
      : [];

    const recommendations = Array.isArray(userAnalytics.recommendations)
      ? (userAnalytics.recommendations as string[])
      : [];

    const lastTrainedTime = userAnalytics.lastTrained
      ? new Date(userAnalytics.lastTrained)
      : null;

    const hoursDiff = lastTrainedTime
      ? (now.getTime() - lastTrainedTime.getTime()) / (1000 * 60 * 60)
      : Infinity;

    if (hoursDiff < 3 && recommendations.length > 0) {
      const cached = await prisma.products.findMany({
        where: withProductNotDeleted({
          id: { in: recommendations },
          status: "Active",
          ...shopFilter,
        }),
        include: { images: orderedImages, Shop: true },
      });
      // Row 370: the stored ids are the ranked ones, in order.
      const shelf = inRankedOrder(cached, recommendations);
      // Row 430: a cache that resolves to nothing is not an answer. Every id in
      // it is delisted, invisible or gone, and serving the generic shelf until
      // the window expires hides a buyer's own picks for up to three hours - the
      // picks a recomputation would produce right now. Fall through instead, so
      // the cache is either a real shelf or it is recomputed.
      if (shelf.length > 0) {
        return res.status(200).json({ success: true, recommendations: shelf });
      }
    }

    if (actions.length < 10) {
      return res
        .status(200)
        .json({ success: true, recommendations: await newestActiveShelf() });
    }

    const allProducts = await prisma.products.findMany({
      where: withProductNotDeleted({ status: "Active", ...shopFilter }),
      select: {
        id: true,
        shopId: true,
        category: true,
        ratings: true,
        isDeleted: true,
        status: true,
      },
      // only the newest products are scored, so a big catalog does not load whole on every request
      orderBy: { createdAt: "desc" },
      take: MAX_PRODUCTS_TO_SCORE,
    });

    const recommendedIds = await recommendProducts(userId, allProducts);

    const recommended =
      recommendedIds.length === 0
        ? []
        : await prisma.products.findMany({
            where: withProductNotDeleted({
              id: { in: recommendedIds },
              status: "Active",
              ...shopFilter,
            }),
            include: { images: orderedImages, Shop: true },
          });

    // Row 370: the scored order, carried through the read.
    const shelf = inRankedOrder(recommended, recommendedIds);

    // Row 373: the cache write is an optimisation, not part of the answer. If the
    // analytics row was deleted between the read at the top of this handler and
    // this write, Prisma answers P2025 - and that used to turn a shelf that was
    // already computed into a 500 with a Try Again button. Anything other than a
    // missing row is still a real failure and still propagates.
    try {
      await prisma.userAnalytics.update({
        where: { userId },
        data: {
          recommendations: recommendedIds,
          lastTrained: now,
        },
      });
    } catch (error: any) {
      if (error?.code !== "P2025") throw error;
    }

    return res.status(200).json({
      success: true,
      recommendations: shelf.length > 0 ? shelf : await newestActiveShelf(),
    });
  } catch (error) {
    return next(error);
  }
};

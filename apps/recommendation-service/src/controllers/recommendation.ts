import { recommendProducts } from "./../services/recommendationService";
import prisma from "@packages/libs/prisma";
import { NextFunction, Response } from "express";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { orderedImages } from "@packages/libs/mongo/images-order";
import { visibleShopIds } from "@packages/libs/mongo/shop-visibility";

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

    const now = new Date();

    if (!userAnalytics) {
      const fallback = await prisma.products.findMany({
        where: withProductNotDeleted({ status: "Active", ...shopFilter }),
        include: { images: orderedImages, Shop: true },
        orderBy: { createdAt: "desc" },
        take: 10,
      });
      return res.status(200).json({ success: true, recommendations: fallback });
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
      return res.status(200).json({ success: true, recommendations: cached });
    }

    if (actions.length < 10) {
      const fallback = await prisma.products.findMany({
        where: withProductNotDeleted({ status: "Active", ...shopFilter }),
        include: { images: orderedImages, Shop: true },
        orderBy: { createdAt: "desc" },
        take: 10,
      });
      return res.status(200).json({ success: true, recommendations: fallback });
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

    const recommended = await prisma.products.findMany({
      where: withProductNotDeleted({
        id: { in: recommendedIds },
        status: "Active",
        ...shopFilter,
      }),
      include: { images: orderedImages, Shop: true },
    });

    await prisma.userAnalytics.update({
      where: { userId },
      data: {
        recommendations: recommendedIds,
        lastTrained: now,
      },
    });

    return res
      .status(200)
      .json({ success: true, recommendations: recommended });
  } catch (error) {
    return next(error);
  }
};

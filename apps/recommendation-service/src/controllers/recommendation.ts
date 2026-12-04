import { recommendProducts } from "./../services/recommendationService";
import prisma from "@packages/libs/prisma";
import { NextFunction, Response } from "express";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { orderedImages } from "@packages/libs/mongo/images-order";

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

    const userAnalytics = await prisma.userAnalytics.findUnique({
      where: { userId },
      select: { actions: true, recommendations: true, lastTrained: true },
    });

    const now = new Date();

    if (!userAnalytics) {
      const fallback = await prisma.products.findMany({
        where: withProductNotDeleted({ status: "Active" }),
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
        where: withProductNotDeleted({ id: { in: recommendations }, status: "Active" }),
        include: { images: orderedImages, Shop: true },
      });
      return res.status(200).json({ success: true, recommendations: cached });
    }

    if (actions.length < 10) {
      const fallback = await prisma.products.findMany({
        where: withProductNotDeleted({ status: "Active" }),
        include: { images: orderedImages, Shop: true },
        orderBy: { createdAt: "desc" },
        take: 10,
      });
      return res.status(200).json({ success: true, recommendations: fallback });
    }

    const allProducts = await prisma.products.findMany({
      where: withProductNotDeleted({ status: "Active" }),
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
      where: withProductNotDeleted({ id: { in: recommendedIds }, status: "Active" }),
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

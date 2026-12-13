import { NextFunction, Response } from "express";
import { NotFoundError, AuthError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { recordShopVisitor } from "@packages/utils/record-shop-visitor";
import { fetchShopRevenueData, fetchShopStats, fetchShopRecentOrders, fetchShopDeviceUsage, fetchShopWorldActivity, fetchShopVisitorAnalytics, fetchShopTopSellingProducts } from "../../utils/dashboardData";
import { fetchShopMoneyChart } from "../../utils/dashboardData";

// get shop analytics
export const getShopAnalytics = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.seller?.id) {
      return next(new AuthError("Only sellers can access shop analytics."));
    }

    const shop = await prisma.shops.findUnique({
      where: { sellerId: req.seller.id },
    });

    if (!shop) {
      return next(new NotFoundError("Shop not found."));
    }

    const analytics = await prisma.shopAnalytics.findUnique({
      where: { shopId: shop.id },
    });

    const followersCount = await prisma.followers.count({
      where: { shopId: shop.id },
    });

    const reviewsCount = await prisma.shopReviws.count({
      where: { shopsId: shop.id },
    });

    const productsCount = await prisma.products.count({
      where: { shopId: shop.id },
    });

    res.status(200).json({
      success: true,
      analytics: analytics || {
        totalVisitors: 0,
        countryStats: {},
        cityStats: {},
        deviceStats: {},
        lastVisitedAt: null,
      },
      stats: {
        followersCount,
        reviewsCount,
        productsCount,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// Dashboard endpoints for seller analytics
export const getShopRevenue = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.seller?.id) {
      return next(new AuthError("Only sellers can access shop revenue data."));
    }

    const period = (req.query.period as "7d" | "30d" | "90d") || "30d";
    // One endpoint, two bases. The chart asks this same route for the ledger's series with
    // series=money rather than adding a route of its own: the sales series is what the shop
    // sold by the day it sold it, the money series is what the ledger recorded by the day it
    // recorded it, and a loss decided today on an order placed forty days ago belongs to
    // today in one and to forty days ago in the other. Absent, this answers the sales series
    // exactly as it did before, so no existing caller changes.
    const data =
      req.query.series === "money"
        ? await fetchShopMoneyChart(req.seller.id, period)
        : await fetchShopRevenueData(req.seller.id, period);
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
};

/**
 * The money chart: what moved in the seller's balance, by the day it moved.
 *
 * A separate route from the revenue chart on purpose. They are two bases - sales by order
 * date, money by the day the movement happened - and one route returning both would invite a
 * reader to plot them on one axis as if they answered one question.
 */

export const getShopStats = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.seller?.id) {
      return next(new AuthError("Only sellers can access shop stats."));
    }

    const data = await fetchShopStats(req.seller.id);
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
};

export const getShopRecentOrders = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.seller?.id) {
      return next(new AuthError("Only sellers can access shop recent orders."));
    }

    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 5));
    const data = await fetchShopRecentOrders(req.seller.id, limit);
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
};

export const getShopDeviceUsage = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.seller?.id) {
      return next(new AuthError("Only sellers can access shop device usage."));
    }

    const data = await fetchShopDeviceUsage(req.seller.id);
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
};

export const getShopWorldActivity = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.seller?.id) {
      return next(
        new AuthError("Only sellers can access shop world activity.")
      );
    }

    const data = await fetchShopWorldActivity(req.seller.id);
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
};

export const getShopVisitorAnalytics = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.seller?.id) {
      return next(new AuthError("Only sellers can access visitor analytics."));
    }

    const data = await fetchShopVisitorAnalytics(req.seller.id);
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
};

export const getShopTopSellingProducts = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.seller?.id) {
      return next(
        new AuthError("Only sellers can access top selling products.")
      );
    }

    const data = await fetchShopTopSellingProducts(req.seller.id);
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
};

// Track shop visitor
export const trackShopVisitor = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { shopId } = req.body;
    const userId = req.user?.id;

    if (!shopId || !userId) {
      return next(new ValidationError("Shop ID and User ID are required"));
    }

    if (!/^[0-9a-fA-F]{24}$/.test(shopId)) {
      return res.status(400).json({ status: "error", message: "Invalid shopId format" });
    }

    const shop = await prisma.shops.findUnique({
      where: { id: shopId },
      select: { id: true },
    });

    if (!shop) {
      return next(new NotFoundError("Shop not found"));
    }

    const user = await prisma.users.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!user) {
      return next(new NotFoundError("User not found"));
    }

    const isNewVisitor = await recordShopVisitor(shopId, userId);

    const lastVisitedAt = new Date();

    // Update first, and count only when there is nothing to update. The count is
    // needed by one arm only - creating the row - and it costs a scan of the
    // shop's whole visitor list, so a visit to a shop whose row already exists
    // must not pay for it. Same shape as the kafka writer (row 428's seller half).
    const { count: updated } = await prisma.shopAnalytics.updateMany({
      where: { shopId },
      data: {
        ...(isNewVisitor ? { totalVisitors: { increment: 1 } } : {}),
        lastVisitedAt,
      },
    });

    if (updated === 0) {
      // The create arm seeded the count with the literal 1, whatever the shop's
      // history was: a shop whose analytics row did not exist yet started at 1, so
      // every visitor who came before the row existed was lost, and a repeat
      // visitor who happened to open the row counted as a new one. The number the
      // row is a cache of is the shop's visitor rows, and `recordShopVisitor` has
      // just written this visit's row, so this count includes this visit - which is
      // exactly what the increment adds on every other write.
      const visitorsSoFar = await prisma.uniqueShopVisitors.count({ where: { shopId } });

      try {
        await prisma.shopAnalytics.create({
          data: { shopId, totalVisitors: visitorsSoFar, lastVisitedAt },
        });
      } catch (error: any) {
        // Two visits racing to open the same shop's row: the unique index on
        // shopId catches it, and this visit goes into the row that won, the way
        // the kafka writer's retry does.
        if (error?.code !== "P2002") throw error;
        if (isNewVisitor) {
          await prisma.shopAnalytics.updateMany({
            where: { shopId },
            data: { totalVisitors: { increment: 1 } },
          });
        }
      }
    }

    res.status(200).json({ message: "Visitor tracked successfully" });
  } catch (error) {
    return next(error);
  }
};

// Identity Verification Controllers

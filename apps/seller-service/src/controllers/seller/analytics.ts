import { NextFunction, Response } from "express";
import { NotFoundError, AuthError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { fetchShopRevenueData, fetchShopStats, fetchShopRecentOrders, fetchShopDeviceUsage, fetchShopWorldActivity, fetchShopVisitorAnalytics, fetchShopTopSellingProducts } from "../../utils/dashboardData";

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
    const data = await fetchShopRevenueData(req.seller.id, period);
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
};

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

    const existingVisitor = await prisma.uniqueShopVisitors.findUnique({
      where: {
        shopId_userId: {
          shopId,
          userId,
        },
      },
    });

    const isNewVisitor = !existingVisitor;

    
    await prisma.uniqueShopVisitors.upsert({
      where: {
        shopId_userId: {
          shopId,
          userId,
        },
      },
      update: {
        visitedAt: new Date(),
      },
      create: {
        shopId,
        userId,
        visitedAt: new Date(),
      },
    });

    await prisma.shopAnalytics.upsert({
      where: { shopId },
      update: {
        totalVisitors: isNewVisitor ? { increment: 1 } : undefined,
        lastVisitedAt: new Date(),
      },
      create: {
        shopId,
        totalVisitors: 1,
        lastVisitedAt: new Date(),
      },
    });

    res.status(200).json({ message: "Visitor tracked successfully" });
  } catch (error) {
    return next(error);
  }
};

// Identity Verification Controllers

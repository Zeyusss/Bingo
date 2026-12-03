import { NextFunction, Response } from "express";
import prisma from "@packages/libs/prisma";

// Follow a shop
export const followShop = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { shopId } = req.body;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: "User not authenticated" });
    }

    if (!shopId) {
      return res.status(400).json({ message: "Shop ID is required" });
    }

    if (!/^[0-9a-fA-F]{24}$/.test(shopId)) {
      return res.status(400).json({ message: "Invalid shopId format" });
    }

    const shop = await prisma.shops.findUnique({
      where: { id: shopId },
    });

    if (!shop || shop.isDeleted) {
      return res.status(404).json({ message: "Shop not found" });
    }

    const existingFollow = await prisma.followers.findFirst({
      where: {
        userId,
        shopId,
      },
    });

    if (existingFollow) {
      return res.status(400).json({ message: "Already following this shop" });
    }

    // Create follow relationship
    try {
      await prisma.followers.create({
        data: {
          userId,
          shopId,
        },
      });
    } catch (error: any) {
      // Two requests can pass the already-following check together; the
      // unique constraint lets only one through, and the other lands here.
      if (error?.code === "P2002") {
        return res.status(400).json({ message: "Already following this shop" });
      }
      throw error;
    }

    res.status(200).json({
      message: "Successfully followed shop",
      success: true,
    });
  } catch (error) {
    console.error("Error following shop:", error);
    return next(error);
  }
};

// Unfollow a shop
export const unfollowShop = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { shopId } = req.body;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: "User not authenticated" });
    }

    if (!shopId) {
      return res.status(400).json({ message: "Shop ID is required" });
    }

    if (!/^[0-9a-fA-F]{24}$/.test(shopId)) {
      return res.status(400).json({ message: "Invalid shopId format" });
    }

    const existingFollow = await prisma.followers.findFirst({
      where: {
        userId,
        shopId,
      },
    });

    if (!existingFollow) {
      return res.status(400).json({ message: "Not following this shop" });
    }

    try {
      await prisma.followers.delete({
        where: {
          id: existingFollow.id,
        },
      });
    } catch (error: any) {
      // A parallel unfollow already removed the row; report the same state.
      if (error?.code === "P2025") {
        return res.status(400).json({ message: "Not following this shop" });
      }
      throw error;
    }

    res.status(200).json({
      message: "Successfully unfollowed shop",
      success: true,
    });
  } catch (error) {
    console.error("Error unfollowing shop:", error);
    return next(error);
  }
};

// Get user's followed shops
export const getUserFollowedShops = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 6));
    const skip = (page - 1) * limit;

    if (!userId) {
      return res.status(401).json({ message: "User not authenticated" });
    }

    const [shops, total] = await Promise.all([
      prisma.shops.findMany({
        where: {
          followers: {
            some: {
              userId,
            },
          },
        },
        include: {
          avatar: {
            select: {
              url: true,
            },
          },
          reviews: {
            select: {
              rating: true,
            },
          },
        },
        skip,
        take: limit,
        orderBy: {
          createdAt: "desc",
        },
      }),
      prisma.shops.count({
        where: {
          followers: {
            some: {
              userId,
            },
          },
        },
      }),
    ]);

    const totalPages = Math.ceil(total / limit);

    res.status(200).json({
      shops,
      pagination: {
        total,
        page,
        totalPages,
        limit,
      },
    });
  } catch (error) {
    console.error("Error fetching followed shops:", error);
    return next(error);
  }
};

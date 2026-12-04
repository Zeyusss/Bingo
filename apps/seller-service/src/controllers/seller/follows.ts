import { NextFunction, Response } from "express";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { pathParam } from "@packages/middleware/params";

//follow a shop
export const followShop = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { shopId } = req.body;

    if (!shopId) {
      return next(new ValidationError("Shop id is required!"));
    }

    if (!/^[0-9a-fA-F]{24}$/.test(shopId)) {
      return next(new ValidationError("Invalid shop id format"));
    }

    const shop = await prisma.shops.findUnique({ where: { id: shopId } });
    if (!shop || shop.isDeleted) {
      return next(new NotFoundError("Shop not found"));
    }

    const existingFollow = await prisma.followers.findFirst({
      where: {
        userId: req.user?.id,
        shopId: shopId,
      },
    });
    if (existingFollow) {
      return res.status(200).json({
        success: true,
        message: "You are already following this shop.",
      });
    }
    let follow;
    try {
      follow = await prisma.followers.create({
        data: {
          userId: req.user?.id,
          shopId: shopId,
        },
      });
    } catch (error: any) {
      // Two requests can pass the already-following check together; the
      // unique constraint lets only one through, and the other lands here.
      if (error?.code === "P2002") {
        return res.status(200).json({
          success: true,
          message: "You are already following this shop.",
        });
      }
      throw error;
    }

    res.status(201).json({
      success: true,
      follow,
    });
  } catch (error) {
    return next(error);
  }
};

//unfollow a shop
export const unfollowShop = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { shopId } = req.body;

    if (!shopId) {
      return next(new ValidationError("Shop id is required!"));
    }

    if (!/^[0-9a-fA-F]{24}$/.test(shopId)) {
      return next(new ValidationError("Invalid shop id format"));
    }

    const existingFollow = await prisma.followers.findFirst({
      where: {
        userId: req.user?.id,
        shopId: shopId,
      },
    });
    if (!existingFollow) {
      return res.status(404).json({
        success: false,
        message: "You are not following this shop",
      });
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
        return res.status(404).json({
          success: false,
          message: "You are not following this shop",
        });
      }
      throw error;
    }

    res.status(200).json({
      success: true,
      message: "Successfully unfollowed the shop.",
    });
  } catch (error) {
    return next(error);
  }
};

//is following
export const isFollowing = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const shopId = pathParam(req, "id");
    if (!shopId) {
      return next(new ValidationError("Shop id is required!"));
    }

    if (!/^[0-9a-fA-F]{24}$/.test(shopId)) {
      return res.status(400).json({ status: "error", message: "Invalid shop id format" });
    }

    const isFollowing = await prisma.followers.findFirst({
      where: {
        userId: req.user?.id,
        shopId: shopId,
      },
    });

    res.status(200).json({
      success: true,
      isFollowing,
    });
  } catch (error) {
    return next(error);
  }
};

import { NextFunction, Response } from "express";
import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";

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
    const follow = await prisma.followers.create({
      data: {
        userId: req.user?.id,
        shopId: shopId,
      },
    });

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
    await prisma.followers.delete({
      where: {
        id: existingFollow.id,
      },
    });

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
    const shopId = req.params.id;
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

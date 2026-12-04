import { NextFunction, Request, Response } from "express";
import { NotFoundError, AuthError, ValidationError } from "@packages/error-handler";
import { imagekit } from "@packages/libs/imagekit";
import prisma from "@packages/libs/prisma";
import { isValidImageBase64 } from "@packages/libs/validation/validateImageBase64";
import { isOwnImageUrl } from "@packages/libs/validation/own-image-url";
import { DEFAULT_PROFILE_IMAGE, DEFAULT_COVER_IMAGE } from "./shared";

// upload image
export const uploadImage = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { file, fileName, folder } = req.body;

    if (!file || !fileName || !folder) {
      return res
        .status(400)
        .json({ success: false, message: "Missing required fields." });
    }

    if (
      typeof folder !== "string" ||
      !/^\/?(shops|shop_profiles|chat-images)(\/[A-Za-z0-9_-]+)*$/.test(folder)
    ) {
      return res
        .status(400)
        .json({ success: false, message: "Images can only go in the shop folders." });
    }

    const sanitizedFileName = fileName.replace(/[^a-zA-Z0-9.\-_]/g, "_").replace(/\.[^.]+$/, "") + ".webp";

    if (!isValidImageBase64(file)) {
      return res.status(400).json({
        success: false,
        message: "Invalid image file. Only JPEG, PNG, and WebP are allowed.",
      });
    }

    const uploadResponse = await imagekit.upload({
      file,
      fileName: sanitizedFileName,
      folder,
    });

    return res.status(201).json({
      success: true,
      file_id: uploadResponse.fileId,
      url: uploadResponse.url,
    });
  } catch (error) {
    console.error("Image Upload Failed:", error);
    return next(error);
  }
};

// update avatar & cover photo
export const updateProfilePictures = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { editType, imageUrl, fileId } = req.body;
    if (!editType || !imageUrl) {
      return next(new ValidationError("Missing required fields!"));
    }

    // The URL must be an image this app uploaded to our own ImageKit account,
    // with its file id: storing any address verbatim lets a seller point
    // their shop at someone else's picture (or any host on the internet).
    if (
      !isOwnImageUrl(imageUrl) ||
      typeof fileId !== "string" ||
      fileId.length === 0 ||
      fileId.length > 200
    ) {
      return next(new ValidationError("Invalid image."));
    }

    if (!req.seller?.id) {
      return next(new AuthError("Only sellers can update profile picture."));
    }

    const shop = await prisma.shops.findUnique({
      where: { sellerId: req.seller.id },
      include: { avatar: true },
    });

    if (!shop) {
      return next(new NotFoundError("Shop not found"));
    }

    // A file id already recorded against a different shop is not this
    // seller's to use.
    const existingImage = await prisma.images.findFirst({
      where: { file_id: fileId },
      select: { shopId: true, userId: true, productsId: true },
    });
    if (
      existingImage &&
      (existingImage.shopId !== shop.id ||
        existingImage.userId ||
        existingImage.productsId)
    ) {
      return next(new ValidationError("Invalid image."));
    }

    if (editType === "cover") {
      const updatedShop = await prisma.shops.update({
        where: { sellerId: req.seller.id },
        data: { coverBanner: imageUrl },
        include: {
          avatar: {
            select: {
              id: true,
              url: true,
            },
          },
        },
      });

      res.status(200).json({
        success: true,
        message: "Cover photo updated successfully!",
        shop: {
          ...updatedShop,
          avatar: updatedShop.avatar?.url || DEFAULT_PROFILE_IMAGE,
          coverBanner: updatedShop.coverBanner || DEFAULT_COVER_IMAGE,
        },
      });
    } else {
      let imageRecord;
      // file_id is unique: a file another row already uses is not this seller's to wear.
      try {

      if (shop.avatar) {
        imageRecord = await prisma.images.update({
          where: { id: shop.avatar.id },
          data: {
            url: imageUrl,
            file_id: fileId || shop.avatar.file_id,
          },
        });
      } else {
        imageRecord = await prisma.images.create({
          data: {
            url: imageUrl,
            file_id: fileId || `shop_avatar_${Date.now()}`,
            shopId: shop.id,
          },
        });

        await prisma.shops.update({
          where: { id: shop.id },
          data: { avatarId: imageRecord.id },
        });
      }
      } catch (error: any) {
        if (error?.code === "P2002") return next(new ValidationError("Invalid image."));
        throw error;
      }

      const updatedShop = await prisma.shops.findUnique({
        where: { id: shop.id },
        include: {
          avatar: {
            select: {
              id: true,
              url: true,
            },
          },
        },
      });

      res.status(200).json({
        success: true,
        message: "Avatar updated successfully!",
        shop: {
          ...updatedShop,
          avatar: updatedShop?.avatar?.url || DEFAULT_PROFILE_IMAGE,
          coverBanner: updatedShop?.coverBanner || DEFAULT_COVER_IMAGE,
        },
      });
    }
  } catch (error) {
    return next(error);
  }
};

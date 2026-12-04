import { omitPassword } from "../../utils/omit-password";
import { NotFoundError, ValidationError } from "@packages/error-handler/index";
import { NextFunction, Response } from "express";
import prisma from "@packages/libs/prisma";
import { isValidImageBase64 } from "@packages/libs/validation/validateImageBase64";
import { imagekit } from "@packages/libs/imagekit";
import { logger } from "./shared";
import { normalizePhone } from "../../utils/auth.helper";

// An avatar must be an image this app uploaded; the shared helper owns the check.
export { isOwnImageUrl } from "@packages/libs/validation/own-image-url";
import { isOwnImageUrl } from "@packages/libs/validation/own-image-url";

// Upload image to ImageKit
export const uploadUserImage = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  const requestId =
    (req.headers["x-request-id"] as string) ||
    `upload_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const requestLogger = logger.forRequest(requestId, req.user?.id, {
    ip: req.ip || req.connection?.remoteAddress,
    userAgent: req.headers["user-agent"],
  });

  try {
    const { image, file, fileName, folder = "chat-images" } = req.body;
    const imageData = image || file;

    if (
      typeof folder !== "string" ||
      !/^\/?(user_profiles|chat-images)(\/[A-Za-z0-9_-]+)*$/.test(folder)
    ) {
      return res.status(400).json({
        success: false,
        message: "Images can only go in the profile and chat folders.",
      });
    }

    if (!imageData || !fileName) {
      throw new ValidationError("Image and fileName are required");
    }

    const MAX_BASE64_SIZE = 5 * 1024 * 1024; // 5MB limit
    if (imageData.length > MAX_BASE64_SIZE) {
      return res.status(400).json({
        success: false,
        message: "Image size exceeds the 5MB limit.",
      });
    }

    const sanitizedFileName = fileName.replace(/[^a-zA-Z0-9.\-_]/g, "_").replace(/\.[^.]+$/, "") + ".webp";

    if (!isValidImageBase64(imageData)) {
      return res.status(400).json({
        success: false,
        message: "Invalid image file. Only JPEG, PNG, and WebP are allowed.",
      });
    }

    await requestLogger.info("User image upload attempt started", {
      metadata: { fileName, folder, userId: req.user?.id },
    });

    const uploadResponse = await imagekit.upload({
      file: imageData,
      fileName: sanitizedFileName,
      folder: folder,
    });

    await requestLogger.info("User image upload completed successfully", {
      metadata: {
        fileName,
        folder,
        userId: req.user?.id,
        imageUrl: uploadResponse.url,
        fileId: uploadResponse.fileId,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Image uploaded successfully",
      imageUrl: uploadResponse.url,
      url: uploadResponse.url,
      file_id: uploadResponse.fileId,
    });
  } catch (error) {
    await requestLogger.error("User image upload failed", {
      metadata: {
        fileName: req.body?.fileName,
        userId: req.user?.id,
        error: error instanceof Error ? error.message : "Unknown error",
      },
    });
    return next(error);
  }
};

// Check if user can change profile picture (90-day restriction)
export const getProfilePictureEligibility = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  const requestId =
    (req.headers["x-request-id"] as string) ||
    `eligibility_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const requestLogger = logger.forRequest(requestId, req.user?.id, {
    ip: req.ip || req.connection?.remoteAddress,
    userAgent: req.headers["user-agent"],
  });

  try {
    const userId = req.user?.id;

    await requestLogger.info("Profile picture eligibility check started", {
      metadata: { userId },
    });

    const user = await prisma.users.findUnique({
      where: { id: userId },
      include: {
        avatar: true,
      },
    });

    if (!user) {
      throw new NotFoundError("User not found");
    }

    let canChange = true;
    let daysRemaining = 0;
    const lastChanged = user.avatarLastChanged;

    if (user.avatarLastChanged) {
      const now = new Date();
      const lastChangedDate = new Date(user.avatarLastChanged);
      const ninetyDaysInMs = 90 * 24 * 60 * 60 * 1000;
      const timeSinceLastChange = now.getTime() - lastChangedDate.getTime();

      if (timeSinceLastChange < ninetyDaysInMs) {
        canChange = false;
        const remainingMs = ninetyDaysInMs - timeSinceLastChange;
        daysRemaining = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
      }
    }

    await requestLogger.info("Profile picture eligibility check completed", {
      metadata: {
        userId,
        canChange,
        daysRemaining,
        hasAvatar: !!user.avatar,
        lastChanged: lastChanged?.toISOString(),
      },
    });

    return res.status(200).json({
      success: true,
      canChange,
      daysRemaining,
      lastChanged: lastChanged?.toISOString(),
      hasAvatar: !!user.avatar,
      message: canChange
        ? "You can change your profile picture"
        : `You can change your profile picture in ${daysRemaining} days`,
    });
  } catch (error) {
    await requestLogger.error("Profile picture eligibility check failed", {
      metadata: {
        userId: req.user?.id,
        error: error instanceof Error ? error.message : "Unknown error",
      },
    });
    return next(error);
  }
};

// Update user profile picture with 90-day restriction
export const updateUserProfilePicture = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  const requestId =
    (req.headers["x-request-id"] as string) ||
    `update_avatar_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const requestLogger = logger.forRequest(requestId, req.user?.id, {
    ip: req.ip || req.connection?.remoteAddress,
    userAgent: req.headers["user-agent"],
  });

  try {
    const { imageUrl, fileId } = req.body;
    const userId = req.user?.id;

    if (!imageUrl || !fileId) {
      throw new ValidationError("Image URL and file ID are required");
    }
    if (!isOwnImageUrl(imageUrl) || typeof fileId !== "string" || fileId.length > 200) {
      throw new ValidationError("Invalid image.");
    }

    // The pair must not already be somebody else's picture. The URL check only
    // proves the file lives on our storage; without this, a copied URL and file
    // id let one account wear another user's image.
    const alreadyUsed = await prisma.images.findFirst({
      where: { OR: [{ file_id: fileId }, { url: imageUrl }] },
      select: { id: true, userId: true },
    });
    if (alreadyUsed?.userId && alreadyUsed.userId !== userId) {
      throw new ValidationError("Invalid image.");
    }

    await requestLogger.info("User profile picture update started", {
      metadata: { userId, imageUrl, fileId },
    });

    const user = await prisma.users.findUnique({
      where: { id: userId },
      include: { avatar: true },
    });

    if (!user) {
      throw new NotFoundError("User not found");
    }

    if (user.avatarLastChanged) {
      const now = new Date();
      const lastChangedDate = new Date(user.avatarLastChanged);
      const ninetyDaysInMs = 90 * 24 * 60 * 60 * 1000;
      const timeSinceLastChange = now.getTime() - lastChangedDate.getTime();

      if (timeSinceLastChange < ninetyDaysInMs) {
        const remainingMs = ninetyDaysInMs - timeSinceLastChange;
        const daysRemaining = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));

        await requestLogger.warning(
          "Profile picture update blocked by 90-day restriction",
          {
            metadata: {
              userId,
              daysRemaining,
              lastChanged: lastChangedDate.toISOString(),
            },
          },
        );

        throw new ValidationError(
          `You can change your profile picture in ${daysRemaining} days`,
        );
      }
    }

    let imageRecord;
    // file_id is unique: a file another row already uses is not this user's to wear.
    try {

    if (user.avatarId && user.avatar) {
      imageRecord = await prisma.images.update({
        where: { id: user.avatarId },
        data: {
          url: imageUrl,
          file_id: fileId,
          // The row may predate ownership: an avatar row with no userId is not
          // protected by the check above and could be worn by anyone.
          userId: userId,
        },
      });
    } else {
      imageRecord = await prisma.images.create({
        data: {
          url: imageUrl,
          file_id: fileId,
          userId: userId,
        },
      });

      await prisma.users.update({
        where: { id: userId },
        data: { avatarId: imageRecord.id },
      });
    }
    } catch (error: any) {
      if (error?.code === "P2002") throw new ValidationError("Invalid image.");
      throw error;
    }

    await prisma.users.update({
      where: { id: userId },
      data: { avatarLastChanged: new Date() },
    });

    const updatedUser = await prisma.users.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
        updatedAt: true,
        avatarLastChanged: true,
        avatar: {
          select: {
            id: true,
            url: true,
          },
        },
      },
    });

    await requestLogger.info(
      "User profile picture update completed successfully",
      {
        metadata: {
          userId,
          imageUrl,
          fileId,
          avatarId: imageRecord.id,
          avatarLastChanged: new Date().toISOString(),
        },
      },
    );

    return res.status(200).json({
      success: true,
      message: "Profile picture updated successfully",
      user: updatedUser ? omitPassword(updatedUser) : null,
    });
  } catch (error) {
    await requestLogger.error("User profile picture update failed", {
      metadata: {
        userId: req.user?.id,
        imageUrl: req.body?.imageUrl,
        error: error instanceof Error ? error.message : "Unknown error",
      },
    });
    return next(error);
  }
};

// Update user profile phone number
export const updateUserProfilePhone = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const { phone } = req.body;

    if (!userId) {
      return next(new ValidationError("User not authenticated"));
    }

    if (!phone) {
      return next(new ValidationError("Phone number is required"));
    }

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) {
      return next(new ValidationError("Invalid phone number format"));
    }

    const updatedUser = await prisma.users.update({
      where: { id: userId },
      data: { phone: normalizedPhone },
      include: {
        avatar: {
          select: { id: true, url: true },
        },
      },
    });

    res.status(200).json({
      success: true,
      message: "Phone number updated successfully",
      user: omitPassword(updatedUser),
    });
  } catch (error) {
    return next(error);
  }
};

// Update user profile (name and phone)
export const updateUserProfile = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { name, phone } = req.body;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: "User not authenticated" });
    }

    if (!name || !phone) {
      return res.status(400).json({ message: "Name and phone are required" });
    }
    if (typeof name !== "string" || typeof phone !== "string") {
      return res.status(400).json({ message: "Name and phone must be text" });
    }
    if (name.trim().length === 0 || name.length > 100) {
      return res.status(400).json({ message: "Name must be 1 to 100 characters" });
    }

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) {
      return res.status(400).json({ message: "Invalid phone number format" });
    }

    const updatedUser = await prisma.users.update({
      where: { id: userId },
      data: {
        name: name.trim(),
        phone: normalizedPhone,
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        createdAt: true,
        avatar: {
          select: {
            id: true,
            url: true,
          },
        },
      },
    });

    res.status(200).json({
      message: "Profile updated successfully",
      user: omitPassword(updatedUser),
    });
  } catch (error) {
    console.error("Error updating user profile:", error);
    return next(error);
  }
};

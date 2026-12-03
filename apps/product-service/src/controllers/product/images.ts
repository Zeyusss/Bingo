import { imagekit } from "@packages/libs/imagekit";
import prisma from "@packages/libs/prisma";
import { isValidImageBase64 } from "@packages/libs/validation/validateImageBase64";
import { NextFunction, Request, Response } from "express";

// upload product image
export const uploadProductImage = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { fileName } = req.body;

    // fileName holds the base64 image payload (not a display name); product UI sends it this way.
    if (!fileName || !isValidImageBase64(fileName)) {
      return res.status(400).json({
        success: false,
        message: "Invalid image file. Only JPEG, PNG, and WebP are allowed.",
      });
    }

    const response = await imagekit.upload({
      file: fileName,
      fileName: `product-${Date.now()}.webp`,
      folder: "/products",
    });
    // Record the upload so only the shop that uploaded it can delete it.
    await prisma.images.create({
      data: {
        file_id: response.fileId,
        url: response.url,
        shopId: (req as any).seller?.shop?.id ?? null,
      },
    });
    res.status(201).json({
      file_url: response.url,
      fileId: response.fileId,
    });
  } catch (error) {
    return next(error);
  }
};

// delete product image
export const deleteProductImage = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { fileId } = req.body;

    const shopId = req.seller?.shop?.id;

    if (!fileId) {
      return res.status(400).json({ status: "error", message: "fileId is required" });
    }

    const images = await prisma.images.findMany({
      where: { file_id: fileId },
      include: { products: { select: { shopId: true } } },
    });

    // Every upload is recorded (see uploadProductImage), so a file id with no
    // row is not something this shop can delete. A saved image belongs to the
    // product's shop; an upload not attached to a product yet belongs to the
    // shop that uploaded it.
    if (images.length === 0) {
      return res.status(404).json({ status: "error", message: "Image not found" });
    }

    const owned = images.some(
      (image) => (image.products?.shopId ?? image.shopId) === shopId,
    );
    if (!owned) {
      return res.status(403).json({ status: "error", message: "Forbidden" });
    }

    const response = await imagekit.deleteFile(fileId);

    await prisma.images.deleteMany({ where: { file_id: fileId } });

    res.status(200).json({
      success: true,
      response,
    });
  } catch (error) {
    return next(error);
  }
};

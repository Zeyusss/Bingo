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

    const image = await prisma.images.findFirst({
      where: { file_id: fileId },
      include: { products: { select: { shopId: true } } },
    });

    // A saved image belongs to the product's shop. An orphan upload row belongs to
    // the shop that uploaded it. No row at all means a fresh upload the form is
    // removing before the product was ever saved: file ids come only from the
    // upload response, so only the uploader knows them.
    if (image) {
      const ownerShopId = image.products?.shopId ?? image.shopId;
      if (ownerShopId !== shopId) {
        return res.status(403).json({ status: "error", message: "Forbidden" });
      }
    }

    const response = await imagekit.deleteFile(fileId);

    if (image) {
      await prisma.images.delete({ where: { id: image.id } });
    }

    res.status(200).json({
      success: true,
      response,
    });
  } catch (error) {
    return next(error);
  }
};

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

    const shopId = (req as any).seller?.shop?.id;

    // A file with no shop behind it has no owner and could never be deleted by
    // anyone, so it is not accepted in the first place.
    if (!shopId) {
      return res.status(403).json({
        success: false,
        message: "Only a seller with a shop can upload product images.",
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
        shopId,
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
      include: { products: { select: { shopId: true, isDeleted: true } } },
    });

    // Every upload is recorded (see uploadProductImage), so a file id with no
    // row is not something this shop can delete. A saved image belongs to the
    // product's shop; an upload not attached to a product yet belongs to the
    // shop that uploaded it.
    if (images.length === 0) {
      return res.status(404).json({ status: "error", message: "Image not found" });
    }

    // Every row for the file must belong to this shop. A duplicate row written
    // by another shop (a product that reused the file id) must not become
    // permission to delete a file that shop is still showing.
    const owned = images.every(
      (image) => (image.products?.shopId ?? image.shopId) === shopId,
    );
    if (!owned) {
      return res.status(403).json({ status: "error", message: "Forbidden" });
    }

    // A live product still shows this file: deleting it would leave that
    // product page with a broken image. Take it off the product first.
    const stillInUse = images.some(
      (image) => image.products != null && !image.products.isDeleted,
    );
    if (stillInUse) {
      return res.status(409).json({
        status: "error",
        message: "This image is still used by a live product. Remove it from the product first.",
      });
    }

    const response = await imagekit.deleteFile(fileId);

    // Only this shop's rows go: another shop's record of the same file id is
    // not this request's to delete.
    await prisma.images.deleteMany({
      where: {
        file_id: fileId,
        OR: [{ shopId }, { products: { shopId } }],
      },
    });

    res.status(200).json({
      success: true,
      response,
    });
  } catch (error) {
    return next(error);
  }
};

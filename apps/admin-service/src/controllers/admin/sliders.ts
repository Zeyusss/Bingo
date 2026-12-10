import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { ValidationError, NotFoundError } from "@packages/error-handler";
import { imagekit } from "@packages/libs/imagekit";
import { isValidImageBase64 } from "@packages/libs/validation/validateImageBase64";
import { pathParam } from "@packages/middleware/params";
import { sliderImageUrlError } from "@packages/utils/slider-image-hosts";

const parseOptionalDate = (value: any, field: string) => {
  if (value === undefined || value === null || value === "") return null;
  const date = new Date(value);
  if (isNaN(date.getTime())) {
    throw new ValidationError(`${field} is not a valid date`);
  }
  return date;
};


export const checkSliderFields = (
  body: any,
): string | null => {
  if (
    typeof body.title !== "string" ||
    body.title.trim().length === 0 ||
    body.title.length > 150
  )
    return "Title must be 1-150 characters";
  // Two rules, and they fail differently. "Is it a URL at all" is the same test linkUrl and
  // buttonUrl below already get, and it is what stops a javascript: value or a bare path being
  // stored as an image. "Is its host one the storefront can render" is the rule that was
  // missing entirely: next/image refuses any host outside the storefront's remotePatterns, and
  // nothing on this path consulted it, so a URL this service accepted could take the home page
  // down. Both live beside the list itself so a host cannot be added in one place only.
  const imageError = sliderImageUrlError(body.imageUrl);
  if (imageError) return imageError;
  if (body.description !== undefined && body.description !== null &&
      (typeof body.description !== "string" || body.description.length > 500))
    return "Description must be at most 500 characters";
  for (const field of ["linkUrl", "buttonUrl"] as const) {
    const value = body[field];
    if (value !== undefined && value !== null && value !== "") {
      if (typeof value !== "string" || !/^https?:\/\//.test(value))
        return field + " must be an http(s) URL";
    }
  }
  if (
    body.overlayOpacity !== undefined &&
    (typeof body.overlayOpacity !== "number" ||
      body.overlayOpacity < 0 ||
      body.overlayOpacity > 1)
  )
    return "overlayOpacity must be between 0 and 1";
  if (
    body.autoplaySpeed !== undefined &&
    (typeof body.autoplaySpeed !== "number" ||
      body.autoplaySpeed < 1000 ||
      body.autoplaySpeed > 60000)
  )
    return "autoplaySpeed must be between 1000 and 60000 ms";
  if (body.isActive !== undefined && typeof body.isActive !== "boolean")
    return "isActive must be a boolean";
  return null;
};

// Get all sliders
export const getAllSliders = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sliders = await prisma.sliders.findMany({
      orderBy: { position: "asc" },
    });

    // If no sliders exist, create some sample data
    if (sliders.length === 0) {
      return res.status(200).json({ success: true, data: [] });
    } else {
      res.status(200).json({
        success: true,
        data: sliders,
      });
    }
  } catch (error) {
    return next(error);
  }
};

// Create new slider
export const createSlider = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      title,
      description,
      imageUrl,
      linkUrl,
      isActive,
      startDate,
      endDate,
      textColor,
      textPosition,
      overlayOpacity,
      buttonText,
      buttonColor,
      buttonUrl,
      autoplaySpeed,
    } = req.body;

    const invalid = checkSliderFields(req.body);
    if (invalid) {
      return next(new ValidationError(invalid));
    }

    // Get the highest position to add new slider at the end
    const lastSlider = await prisma.sliders.findFirst({
      orderBy: { position: "desc" },
    });

    const newPosition = lastSlider ? lastSlider.position + 1 : 0;

    const slider = await prisma.sliders.create({
      data: {
        title,
        description: description || null,
        imageUrl,
        linkUrl: linkUrl || null,
        isActive: isActive !== undefined ? isActive : true,
        startDate: parseOptionalDate(startDate, "startDate"),
        endDate: parseOptionalDate(endDate, "endDate"),
        textColor: textColor || "#ffffff",
        textPosition: textPosition || "left",
        overlayOpacity: overlayOpacity !== undefined ? overlayOpacity : 0.3,
        buttonText: buttonText || "Learn More",
        buttonColor: buttonColor || "#000000",
        buttonUrl: buttonUrl || null,
        autoplaySpeed: autoplaySpeed || 6000,
        position: newPosition,
      },
    });

    res.status(201).json({
      success: true,
      message: "Slider created successfully",
      data: slider,
    });
  } catch (error) {
    return next(error);
  }
};

// Update slider
export const updateSlider = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sliderId = pathParam(req, "sliderId");
    if (!/^[0-9a-fA-F]{24}$/.test(sliderId)) {
      return next(new ValidationError("Invalid slider id format"));
    }

    const {
      title,
      description,
      imageUrl,
      linkUrl,
      isActive,
      startDate,
      endDate,
      textColor,
      textPosition,
      overlayOpacity,
      buttonText,
      buttonColor,
      buttonUrl,
      autoplaySpeed,
    } = req.body;

    const invalid = checkSliderFields(req.body);
    if (invalid) {
      return next(new ValidationError(invalid));
    }

    let slider;
    try {
      slider = await prisma.sliders.update({
        where: { id: sliderId },
        data: {
        title,
        description: description || null,
        imageUrl,
        linkUrl: linkUrl || null,
        isActive: isActive !== undefined ? isActive : true,
        startDate: parseOptionalDate(startDate, "startDate"),
        endDate: parseOptionalDate(endDate, "endDate"),
        textColor: textColor || "#ffffff",
        textPosition: textPosition || "left",
        overlayOpacity: overlayOpacity !== undefined ? overlayOpacity : 0.3,
        buttonText: buttonText || "Learn More",
        buttonColor: buttonColor || "#000000",
        buttonUrl: buttonUrl || null,
        autoplaySpeed: autoplaySpeed || 6000,
        },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return next(new NotFoundError("Slider not found"));
      }
      throw error;
    }

    res.status(200).json({
      success: true,
      message: "Slider updated successfully",
      data: slider,
    });
  } catch (error) {
    return next(error);
  }
};

// Delete slider
export const deleteSlider = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sliderId = pathParam(req, "sliderId");
    if (!/^[0-9a-fA-F]{24}$/.test(sliderId)) {
      return next(new ValidationError("Invalid slider id format"));
    }


    const slider = await prisma.sliders.findUnique({
      where: { id: sliderId },
    });

    if (!slider) {
      return res.status(404).json({
        success: false,
        message: "Slider not found",
      });
    }

    await prisma.sliders.delete({
      where: { id: sliderId },
    });

    // Reorder remaining sliders to fill the gap
    const remainingSliders = await prisma.sliders.findMany({
      where: { position: { gt: slider.position } },
      orderBy: { position: "asc" },
    });

    for (let i = 0; i < remainingSliders.length; i++) {
      await prisma.sliders.update({
        where: { id: remainingSliders[i].id },
        data: { position: slider.position + i },
      });
    }

    res.status(200).json({
      success: true,
      message: "Slider deleted successfully",
    });
  } catch (error) {
    return next(error);
  }
};

// Reorder sliders
export const reorderSliders = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { sliderIds } = req.body;

    if (!Array.isArray(sliderIds)) {
      return next(new ValidationError("sliderIds array is required"));
    }
    if (
      sliderIds.some(
        (id: any) => typeof id !== "string" || !/^[0-9a-fA-F]{24}$/.test(id),
      )
    ) {
      return next(new ValidationError("Invalid slider id format"));
    }

    // Update positions based on the new order
    for (let i = 0; i < sliderIds.length; i++) {
      await prisma.sliders.update({
        where: { id: sliderIds[i] },
        data: { position: i },
      });
    }

    const updatedSliders = await prisma.sliders.findMany({
      orderBy: { position: "asc" },
    });

    res.status(200).json({
      success: true,
      message: "Sliders reordered successfully",
      data: updatedSliders,
    });
  } catch (error) {
    return next(error);
  }
};

// Upload slider image
export const uploadSliderImage = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { file, fileName, folder } = req.body;

    if (!file) {
      return next(new ValidationError("No image file provided"));
    }

    if (!isValidImageBase64(file)) {
      return next(new ValidationError("The file is not a valid image."));
    }

    if (
      folder !== undefined &&
      folder !== null &&
      (typeof folder !== "string" || !/^\/?sliders(\/[A-Za-z0-9_-]+)*$/.test(folder))
    ) {
      return next(new ValidationError("Images can only go in the sliders folder."));
    }

    // Upload to ImageKit using base64
    const baseName = (fileName || `slider_${Date.now()}`).replace(/[^a-zA-Z0-9.\-_]/g, "_").replace(/\.[^.]+$/, "");
    const uploadResponse = await imagekit.upload({
      file: file,
      fileName: `${baseName}.webp`,
      folder: folder || "/sliders",
    });

    res.status(200).json({
      success: true,
      message: "Image uploaded successfully",
      imageUrl: uploadResponse.url,
      fileId: uploadResponse.fileId,
    });
  } catch (error) {
    return next(error);
  }
};

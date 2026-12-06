import prisma from "@packages/libs/prisma";
import { NextFunction, Request, Response } from "express";
import { visibleProductShopFilter, visibleShopIds } from "../../utils/shop-visibility";
import { resolveCategoryValues } from "@packages/libs/validation/categories";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";

export const getCategories = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const config = await prisma.site_config.findFirst();
    if (!config) {
      return res.status(404).json({ message: "Categories not found" });
    }

    return res.status(200).json({
      categories: config.categories,
      subCategories: config.subCategories,
    });
  } catch (error) {
    return next(error);
  }
};

export const getCategoriesWithCount = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const config = await prisma.site_config.findFirst();

    if (!config) {
      return res.status(404).json({ message: "Config not found" });
    }

    const categoryCounts = await Promise.all(
      config.categories.map(async (category: string) => {
        // The site config can hold either the slug or the display name; count
        // whichever shape products are actually stored in, or the sidebar says
        // "Home Decor 0" next to a page full of home decor.
        const categoryValues = resolveCategoryValues(category);
        const count = await prisma.products.count({
          where: withProductNotDeleted({
            category: categoryValues.length === 1 ? categoryValues[0] : { in: categoryValues },
            status: "Active",
            ...(await visibleProductShopFilter()),
          }),
        });
        return {
          name: category,
          count,
        };
      }),
    );
    return res.status(200).json({
      categories: categoryCounts,
    });
  } catch (error) {
    return next(error);
  }
};

export const getColorsWithCount = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const products = await prisma.products.findMany({
      where: withProductNotDeleted({
        status: "Active",
        ...(await visibleProductShopFilter()),
      }),
      select: {
        colors: true,
      },
    });

    const colorCounts: { [key: string]: number } = {};

    products.forEach((product) => {
      if (product.colors && Array.isArray(product.colors)) {
        product.colors.forEach((color: string) => {
          if (color && color.trim()) {
            colorCounts[color] = (colorCounts[color] || 0) + 1;
          }
        });
      }
    });

    const colorsWithCount = Object.entries(colorCounts).map(
      ([colorValue, count]) => ({
        name: getColorName(colorValue),
        code: getColorCode(colorValue),
        count: count,
      }),
    );
    res.status(200).json({ colors: colorsWithCount });
  } catch (error) {
    return next(error);
  }
};

const getColorName = (hexCode: string): string => {
  if (!hexCode.startsWith("#")) {
    return hexCode;
  }

  const hex = hexCode.replace("#", "");
  const r = parseInt(hex.substr(0, 2), 16);
  const g = parseInt(hex.substr(2, 2), 16);
  const b = parseInt(hex.substr(4, 2), 16);

  const brightness = (r + g + b) / 3;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);

  if (max - min < 30) {
    if (brightness < 50) return "Black";
    if (brightness < 100) return "Dark Gray";
    if (brightness < 150) return "Gray";
    if (brightness < 200) return "Light Gray";
    return "White";
  }

  if (r >= g && r >= b) {
    if (g > b + 30) {
      return brightness > 200
        ? "Light Orange"
        : brightness > 80
          ? "Orange"
          : "Dark Orange";
    } else if (b > g + 30) {
      return brightness > 200
        ? "Light Pink"
        : brightness > 80
          ? "Pink"
          : "Dark Pink";
    } else {
      return brightness > 200
        ? "Light Red"
        : brightness > 80
          ? "Red"
          : "Dark Red";
    }
  } else if (g >= r && g >= b) {
    if (r > b + 30) {
      return brightness > 200
        ? "Light Yellow"
        : brightness > 80
          ? "Yellow"
          : "Dark Yellow";
    } else if (b > r + 30) {
      return brightness > 200
        ? "Light Teal"
        : brightness > 80
          ? "Teal"
          : "Dark Teal";
    } else {
      return brightness > 200
        ? "Light Green"
        : brightness > 80
          ? "Green"
          : "Dark Green";
    }
  } else {
    if (r > g + 30) {
      return brightness > 200
        ? "Light Purple"
        : brightness > 80
          ? "Purple"
          : "Dark Purple";
    } else if (g > r + 30) {
      return brightness > 200
        ? "Light Cyan"
        : brightness > 80
          ? "Cyan"
          : "Dark Cyan";
    } else {
      return brightness > 200
        ? "Light Blue"
        : brightness > 80
          ? "Blue"
          : "Dark Blue";
    }
  }
};

const getColorCode = (colorName: string): string => {
  const colorMap: { [key: string]: string } = {
    Red: "#FF0000",
    Blue: "#0000FF",
    Green: "#008000",
    Yellow: "#FFFF00",
    Black: "#000000",
    White: "#FFFFFF",
    Pink: "#FFC0CB",
    Purple: "#800080",
    Orange: "#FFA500",
    Brown: "#A52A2A",
    Gray: "#808080",
    Grey: "#808080",
    Navy: "#000080",
    Maroon: "#800000",
    Teal: "#008080",
    Olive: "#808000",
    Silver: "#C0C0C0",
    Gold: "#FFD700",
    Beige: "#F5F5DC",
    Cream: "#FFFDD0",
  };

  if (colorName.startsWith("#")) {
    return colorName;
  }

  return colorMap[colorName] || "#CCCCCC";
};

export const getBrandsShowcase = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    // Only shops the public can see: verified seller, not blocked, not deleted.
    // Without this a blocked seller's shop appeared as a brand on the homepage.
    const brands = await prisma.shops.findMany({
      take: 10,
      where: { id: { in: await visibleShopIds() } },
      orderBy: { createdAt: "desc" },
      include: {
        avatar: true,
        sellers: {
          select: {
            country: true,
          },
        },
      },
    });

    const data = brands.map((brand) => ({
      id: brand.id,
      name: brand.name,
      city: brand.address,
      country: brand.sellers?.country || "",
      avatarUrl: brand.avatar?.url || "",
    }));

    res.status(200).json({ brands: data });
  } catch (error) {
    return next(error);
  }
};

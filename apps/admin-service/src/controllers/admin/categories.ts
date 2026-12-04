import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { Prisma } from "@prisma/client";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { pathParam } from "@packages/middleware/params";

// CATEGORY & SUBCATEGORY
export const getConfig = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const config = await prisma.site_config.findFirst();
    return res.status(200).json({
      categories: config?.categories || [],
      subCategories: config?.subCategories || {},
    });
  } catch (error) {
    return next(error);
  }
};

export const addCategory = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { categoryName } = req.body;
    if (
      typeof categoryName !== "string" ||
      categoryName.trim().length === 0 ||
      categoryName.trim().length > 50
    ) {
      return sendApiError(res, 400, "categoryName must be 1-50 characters");
    }
    const name = categoryName.trim();
    const config = await prisma.site_config.findFirst();
    if (!config) return sendApiError(res, 500, "Site config not found");
    if (config.categories.includes(name)) {
      return sendApiError(res, 400, "Category already exists");
    }
    const updated = await prisma.site_config.update({
      where: { id: config.id },
      data: {
        categories: { set: [...config.categories, name] },
        subCategories: {
          ...(config.subCategories as Prisma.JsonObject),
          [name]: [],
        },
      },
    });
    return res
      .status(201)
      .json({ success: true, categories: updated.categories });
  } catch (error) {
    return next(error);
  }
};

export const addSubcategory = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { categoryName, subcategoryName } = req.body;
    if (
      typeof categoryName !== "string" ||
      typeof subcategoryName !== "string" ||
      categoryName.trim().length === 0 ||
      subcategoryName.trim().length === 0 ||
      categoryName.trim().length > 50 ||
      subcategoryName.trim().length > 50
    ) {
      return sendApiError(
        res,
        400,
        "categoryName and subcategoryName must be 1-50 characters",
      );
    }
    const config = await prisma.site_config.findFirst();
    if (!config) return sendApiError(res, 500, "Site config not found");
    const subCategories = {
      ...(config.subCategories as Record<string, string[]>),
    };
    if (!subCategories[categoryName]) {
      return sendApiError(res, 400, "Category does not exist");
    }
    if (subCategories[categoryName].includes(subcategoryName.trim())) {
      return sendApiError(res, 400, "Subcategory already exists");
    }
    subCategories[categoryName] = [
      ...subCategories[categoryName],
      subcategoryName.trim(),
    ];
    const updated = await prisma.site_config.update({
      where: { id: config.id },
      data: { subCategories: subCategories as Prisma.JsonObject },
    });
    return res
      .status(201)
      .json({ success: true, subCategories: updated.subCategories });
  } catch (error) {
    return next(error);
  }
};

export const deleteCategory = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const name = pathParam(req, "name");
    const config = await prisma.site_config.findFirst();
    if (!config) return sendApiError(res, 500, "Site config not found");
    if (!config.categories.includes(name)) {
      return sendApiError(res, 404, "Category not found");
    }
    // Products keep the category as a plain string, so removing it here would
    // leave them pointing at a category that no longer exists: they vanish
    // from category pages and the filters break. Move them first.
    const stillUsed = await prisma.products.count({
      where: withProductNotDeleted({ category: name, }),
    });
    if (stillUsed > 0) {
      return sendApiError(
        res,
        409,
        `${stillUsed} product(s) still use this category. Move them to another category first.`,
      );
    }

    const newCategories = config.categories.filter((cat) => cat !== name);
    const subCategories = {
      ...(config.subCategories as Record<string, string[]>),
    };
    delete subCategories[name];
    const updated = await prisma.site_config.update({
      where: { id: config.id },
      data: {
        categories: { set: newCategories },
        subCategories: subCategories as Prisma.JsonObject,
      },
    });
    return res
      .status(200)
      .json({ success: true, categories: updated.categories });
  } catch (error) {
    return next(error);
  }
};

export const deleteSubcategory = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const category = pathParam(req, "category");
    const name = pathParam(req, "name");
    const config = await prisma.site_config.findFirst();
    if (!config) return sendApiError(res, 500, "Site config not found");
    const subCategories = {
      ...(config.subCategories as Record<string, string[]>),
    };
    if (!subCategories[category]) {
      return sendApiError(res, 404, "Category not found");
    }
    if (!subCategories[category].includes(name)) {
      return sendApiError(res, 404, "Subcategory not found");
    }
    subCategories[category] = subCategories[category].filter(
      (sub: string) => sub !== name,
    );
    const updated = await prisma.site_config.update({
      where: { id: config.id },
      data: { subCategories: subCategories as Prisma.JsonObject },
    });
    return res
      .status(200)
      .json({ success: true, subCategories: updated.subCategories });
  } catch (error) {
    return next(error);
  }
};

// Reorder categories
export const reorderCategories = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { categories } = req.body;
    if (!Array.isArray(categories)) {
      return sendApiError(res, 400, "categories array is required");
    }

    const config = await prisma.site_config.findFirst();
    if (!config) return sendApiError(res, 500, "Site config not found");

    const existingCategories = config.categories;
    const isValid =
      categories.length === existingCategories.length &&
      new Set(categories).size === categories.length &&
      categories.every((cat: string) => existingCategories.includes(cat));

    if (!isValid) {
      return sendApiError(
        res,
        400,
        "Reordering must list every existing category exactly once",
      );
    }

    const updated = await prisma.site_config.update({
      where: { id: config.id },
      data: { categories: { set: categories } },
    });

    return res.status(200).json({
      success: true,
      message: "Categories reordered successfully",
      categories: updated.categories,
    });
  } catch (error) {
    return next(error);
  }
};

// Reorder subcategories within a category
export const reorderSubcategories = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { categoryName, subcategories } = req.body;
    if (!categoryName || !Array.isArray(subcategories)) {
      return sendApiError(
        res,
        400,
        "categoryName and subcategories array are required",
      );
    }

    const config = await prisma.site_config.findFirst();
    if (!config) return sendApiError(res, 500, "Site config not found");

    const subCategories = {
      ...(config.subCategories as Record<string, string[]>),
    };

    if (!subCategories[categoryName]) {
      return sendApiError(res, 404, "Category not found");
    }

    const existingSubcategories = subCategories[categoryName];
    const isValid =
      subcategories.length === existingSubcategories.length &&
      new Set(subcategories).size === subcategories.length &&
      subcategories.every((sub: string) => existingSubcategories.includes(sub));

    if (!isValid) {
      return sendApiError(
        res,
        400,
        "Reordering must list every existing subcategory exactly once",
      );
    }

    subCategories[categoryName] = subcategories;

    const updated = await prisma.site_config.update({
      where: { id: config.id },
      data: { subCategories: subCategories as Prisma.JsonObject },
    });

    return res.status(200).json({
      success: true,
      message: "Subcategories reordered successfully",
      subCategories: updated.subCategories,
    });
  } catch (error) {
    return next(error);
  }
};

// Move subcategory from one category to another
export const moveSubcategory = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { subcategoryName, fromCategory, toCategory } = req.body;

    if (!subcategoryName || !fromCategory || !toCategory) {
      return sendApiError(
        res,
        400,
        "subcategoryName, fromCategory, and toCategory are required",
      );
    }

    const config = await prisma.site_config.findFirst();
    if (!config) return sendApiError(res, 500, "Site config not found");

    const subCategories = {
      ...(config.subCategories as Record<string, string[]>),
    };

    if (!subCategories[fromCategory]) {
      return sendApiError(res, 404, "Source category not found");
    }

    if (!subCategories[toCategory]) {
      return sendApiError(res, 404, "Target category not found");
    }

    if (!subCategories[fromCategory].includes(subcategoryName)) {
      return sendApiError(res, 404, "Subcategory not found in source category");
    }

    if (subCategories[toCategory].includes(subcategoryName)) {
      return sendApiError(
        res,
        400,
        "Subcategory already exists in target category",
      );
    }

    subCategories[fromCategory] = subCategories[fromCategory].filter(
      (sub: string) => sub !== subcategoryName,
    );

    subCategories[toCategory] = [...subCategories[toCategory], subcategoryName];

    const updated = await prisma.site_config.update({
      where: { id: config.id },
      data: { subCategories: subCategories as Prisma.JsonObject },
    });

    return res.status(200).json({
      success: true,
      message: "Subcategory moved successfully",
      subCategories: updated.subCategories,
    });
  } catch (error) {
    return next(error);
  }
};

// Verification Management Controllers

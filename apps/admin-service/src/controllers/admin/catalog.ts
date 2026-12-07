import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";

// get all products
export const getAllProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;
    const showDeleted = req.query.showDeleted === "true";
    // A product is a row with no starting_date; a row with one is an event (row
    // 425). It used to require the ending date absent too, so a row with only an
    // end date was in neither list. Splitting on starting_date alone is also how
    // the seller side and the public shop already split them. An unwritten
    // optional date is absent on Mongo, not null.
    const noDates = {
      OR: [{ starting_date: null }, { starting_date: { isSet: false } }],
    };
    const where = showDeleted
      ? { isDeleted: true, ...noDates }
      : withProductNotDeleted(noDates);

    const [products, totalProducts] = await Promise.all([
      prisma.products.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          title: true,
          slug: true,
          detailed_description: true,
          short_description: true,
          sale_price: true,
          regular_price: true,
          stock: true,
          createdAt: true,
          ratings: true,
          category: true,
          subCategory: true,
          isDeleted: true,
          tags: true,
          images: {
            select: { url: true },
            take: 1,
          },
          Shop: {
            select: { name: true },
          },
        },
      }),
      prisma.products.count({ where }),
    ]);

    const totalPages = Math.ceil(totalProducts / limit);
    res.status(200).json({
      success: true,
      data: products,
      meta: {
        totalProducts,
        currentPage: page,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

//get all events
export const getAllEvents = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;
    const showDeleted = req.query.showDeleted === "true";
    const where = showDeleted
      ? { isDeleted: true, starting_date: { not: null } }
      : withProductNotDeleted({ starting_date: { not: null } });

    const [events, totalEvents] = await Promise.all([
      prisma.products.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          title: true,
          slug: true,
          sale_price: true,
          stock: true,
          createdAt: true,
          ratings: true,
          category: true,
          isDeleted: true,
          starting_date: true,
          ending_date: true,
          images: {
            select: { url: true },
            take: 1,
          },
          Shop: {
            select: { name: true },
          },
        },
      }),
      prisma.products.count({ where }),
    ]);

    const totalPages = Math.ceil(totalEvents / limit);
    res.status(200).json({
      success: true,
      data: events,
      meta: {
        totalEvents,
        currentPage: page,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// fetch all customizations
export const getAllCustomizations = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const config = await prisma.site_config.findFirst();

    return res.status(200).json({
      categories: config?.categories || [],
      subCategories: config?.subCategories || {},
      logo: config?.logo || null,
      banner: config?.banner || null,
    });
  } catch (error) {
    return next(error);
  }
};

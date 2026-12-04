import { NextFunction, Response } from "express";
import { AuthError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { sendZodValidationError } from "@packages/libs/validation/zodValidation";
import { createEventSchema, updateEventSchema } from "../../schemas/event.schemas";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { pathParam } from "@packages/middleware/params";

// get seller events (public preview)
export const getSellerEvents = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 10));
    const skip = (page - 1) * limit;
    const search = req.query.search as string;
    const sortBy = req.query.sortBy as string || 'createdAt';
    const sortOrder = req.query.sortOrder as string || 'desc';
    const eventStatus = req.query.eventStatus as string;
const dateFrom = req.query.dateFrom as string;
    const dateTo = req.query.dateTo as string;

    if (!/^[0-9a-fA-F]{24}$/.test(pathParam(req, "id"))) {
      return res.status(400).json({ status: "error", message: "Invalid shop id format" });
    }

    const whereClause: any = {
      status: "Active",
      starting_date: {
        not: null,
      },
      shopId: pathParam(req, "id"),
    };


    if (search) {
      const searchRx = escapeRegex(String(Array.isArray(search) ? search[0] : search));
      whereClause.OR = [
        {
          title: {
            contains: searchRx,
            mode: 'insensitive',
          },
        },
        {
          short_description: {
            contains: searchRx,
            mode: 'insensitive',
          },
        },
        {
          detailed_description: {
            contains: searchRx,
            mode: 'insensitive',
          },
        },
      ];
    }


    const now = new Date();
    if (eventStatus && eventStatus !== 'all') {
      switch (eventStatus) {
        case 'active':
          whereClause.starting_date = {
            ...whereClause.starting_date,
            lte: now,
          };
          whereClause.ending_date = {
            gte: now,
          };
          break;
        case 'upcoming':
          whereClause.starting_date = {
            ...whereClause.starting_date,
            gt: now,
          };
          break;
        case 'ended':
          whereClause.ending_date = {
            lt: now,
          };
          break;
      }
    }


    if (dateFrom) {
      const from = new Date(dateFrom);
      if (isNaN(from.getTime())) {
        return next(new ValidationError("Invalid dateFrom"));
      }
      whereClause.starting_date = {
        ...whereClause.starting_date,
        gte: from,
      };
    }
    if (dateTo) {
      const to = new Date(dateTo);
      if (isNaN(to.getTime())) {
        return next(new ValidationError("Invalid dateTo"));
      }
      whereClause.ending_date = {
        ...whereClause.ending_date,
        lte: to,
      };
    }


    const orderByClause: any = {};
    const validSortFields = ['title', 'regular_price', 'sale_price', 'stock', 'starting_date', 'ending_date', 'createdAt'];
    const sortField = validSortFields.includes(sortBy) ? sortBy : 'createdAt';
    orderByClause[sortField] = sortOrder === 'asc' ? 'asc' : 'desc';

    const [products, total] = await Promise.all([
      prisma.products.findMany({
        where: withProductNotDeleted(whereClause),
        skip,
        take: limit,
        orderBy: orderByClause,
        include: {
          images: true,
          Shop: {
            select: {
              name: true,
            },
          },
        },
      }),
      prisma.products.count({
        where: withProductNotDeleted(whereClause),
      }),
    ]);


    const shopId = pathParam(req, "id");
    const now2 = new Date();

    const [activeEvents, upcomingEvents, endedEvents] = await Promise.all([
      prisma.products.count({
        where: {
          shopId,
          status: "Active",
          starting_date: { not: null, lte: now2 },
          ending_date: { not: null, gte: now2 },
        },
      }),
      prisma.products.count({
        where: {
          shopId,
          status: "Active",
          starting_date: { not: null, gt: now2 },
        },
      }),
      prisma.products.count({
        where: {
          shopId,
          status: "Active",
          ending_date: { not: null, lt: now2 },
        },
      }),
    ]);

    const totalEvents = activeEvents + upcomingEvents + endedEvents;

    res.status(200).json({
      success: true,
      products,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNext: page < Math.ceil(total / limit),
        hasPrev: page > 1,
      },
      summary: {
        totalEvents,
        activeEvents,
        upcomingEvents,
        endedEvents,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// Create event by updating product with starting_date and ending_date
export const createEvent = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const parsed = createEventSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendZodValidationError(res, parsed.error);
    }
    const { productId, starting_date, ending_date, discount_percentage } =
      parsed.data;
    const startDate = starting_date;
    const endDate = ending_date;

    const shopId = req.seller?.shop?.id;
    if (!shopId) {
      return next(new AuthError("Shop not found for this seller"));
    }

    const existingProduct = await prisma.products.findFirst({
      where: {
        id: productId,
        shopId,
      },
    });

    if (!existingProduct) {
      const productExists = await prisma.products.findUnique({
        where: { id: productId },
        select: { id: true },
      });
      if (productExists) {
        return res.status(403).json({ message: "Forbidden" });
      }
      return next(new ValidationError("Product not found or doesn't belong to this seller"));
    }

    if (existingProduct.starting_date) {
      return next(new ValidationError("Product is already set as an event"));
    }

    const updateData: any = {
      starting_date: startDate,
      ending_date: endDate,
    };

    if (discount_percentage && discount_percentage > 0 && discount_percentage <= 100) {
      const discountedPrice = existingProduct.regular_price * (1 - discount_percentage / 100);
      updateData.sale_price = Math.round(discountedPrice * 100) / 100;
    }


    const updatedProduct = await prisma.products.update({
      where: {
        id: productId,
      },
      data: updateData,
      include: {
        images: true,
        Shop: true,
      },
    });

    res.status(200).json({
      success: true,
      message: "Event created successfully",
      product: updatedProduct,
    });
  } catch (error) {
    return next(error);
  }
};

// Update event by modifying product dates and discount
export const updateEvent = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const parsed = updateEventSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendZodValidationError(res, parsed.error);
    }
    const { productId, starting_date, ending_date, discount_percentage } =
      parsed.data;
    const startDate = starting_date;
    const endDate = ending_date;

    const shopId = req.seller?.shop?.id;
    if (!shopId) {
      return next(new AuthError("Shop not found for this seller"));
    }

    const existingProduct = await prisma.products.findFirst({
      where: {
        id: productId,
        shopId,
      },
    });

    if (!existingProduct) {
      const productExists = await prisma.products.findUnique({
        where: { id: productId },
        select: { id: true },
      });
      if (productExists) {
        return res.status(403).json({ message: "Forbidden" });
      }
      return next(new ValidationError("Product not found or doesn't belong to this seller"));
    }

    if (!existingProduct.starting_date) {
      return next(new ValidationError("Product is not set as an event"));
    }

    const updateData: any = {
      starting_date: startDate,
      ending_date: endDate,
    };

    if (discount_percentage && discount_percentage > 0 && discount_percentage <= 100) {
      const originalPrice = existingProduct.regular_price;
      const discountedPrice = originalPrice * (1 - discount_percentage / 100);
      updateData.sale_price = Math.round(discountedPrice * 100) / 100;
    } else if (discount_percentage === 0) {
      updateData.sale_price = existingProduct.regular_price;
    }


    const updatedProduct = await prisma.products.update({
      where: {
        id: productId,
      },
      data: updateData,
      include: {
        images: true,
        Shop: true,
      },
    });

    res.status(200).json({
      success: true,
      message: "Event updated successfully",
      product: updatedProduct,
    });
  } catch (error) {
    return next(error);
  }
};

// Remove event by clearing product dates (convert back to regular product)
export const removeEvent = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const productId = req.body?.productId || pathParam(req, "id");

    if (!productId) {
      return next(new ValidationError("Product ID is required!"));
    }

    if (typeof productId !== "string" || !/^[0-9a-fA-F]{24}$/.test(productId)) {
      return next(new ValidationError("Invalid product id format"));
    }

    const shopId = req.seller?.shop?.id;
    if (!shopId) {
      return next(new AuthError("Shop not found for this seller"));
    }

    const existingProduct = await prisma.products.findFirst({
      where: {
        id: productId,
        shopId,
      },
    });

    if (!existingProduct) {
      const productExists = await prisma.products.findUnique({
        where: { id: productId },
        select: { id: true },
      });
      if (productExists) {
        return res.status(403).json({ message: "Forbidden" });
      }
      return next(new ValidationError("Product not found or doesn't belong to this seller"));
    }

    if (!existingProduct.starting_date) {
      return next(new ValidationError("Product is not set as an event"));
    }

    const updatedProduct = await prisma.products.update({
      where: {
        id: productId,
      },
      data: {
        starting_date: null,
        ending_date: null,
        sale_price: existingProduct.regular_price,
      },
      include: {
        images: true,
        Shop: true,
      },
    });

    res.status(200).json({
      success: true,
      message: "Event removed successfully. Product converted back to regular product.",
      product: updatedProduct,
    });
  } catch (error) {
    return next(error);
  }
};

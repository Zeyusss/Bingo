import { NextFunction, Response } from "express";
import prisma from "@packages/libs/prisma";
import { DEFAULT_PROFILE_IMAGE, DEFAULT_COVER_IMAGE } from "./shared";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { orderedImages } from "@packages/libs/mongo/images-order";
import { pathParam } from "@packages/middleware/params";

// get seller products (public preview)
export const getSellerProducts = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 10, 100));
const skip = (page - 1) * limit;

    if (!/^[0-9a-fA-F]{24}$/.test(pathParam(req, "id"))) {
      return res.status(400).json({ status: "error", message: "Invalid shop id format" });
    }

    const [products, total] = await Promise.all([
       prisma.products.findMany({
         where: withProductNotDeleted({
           status: "Active",
           // an unwritten optional date is absent on Mongo, not null
           OR: [{ starting_date: null }, { starting_date: { isSet: false } }],
           shopId: pathParam(req, "id"),
        }),
        skip,
        take: limit,
        orderBy: {
          createdAt: "desc",
        },
        include: {
          images: orderedImages,
          Shop: {
            include: {
              avatar: true,
              sellers: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
        },
      }),
      prisma.products.count({
        where: withProductNotDeleted({
          status: "Active",
          OR: [{ starting_date: null }, { starting_date: { isSet: false } }],
          shopId: pathParam(req, "id"),
        }),
      }),
    ]);

    const productsWithDefaults = products.map((product: any) => ({
      ...product,
      Shop: {
        ...product.Shop,
        avatar: {
          url: product.Shop?.avatar?.url || DEFAULT_PROFILE_IMAGE,
        },
        coverBanner: product.Shop?.coverBanner || DEFAULT_COVER_IMAGE,
      },
    }));

    res.status(200).json({
      success: true,
      products: productsWithDefaults,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return next(error);
  }
};

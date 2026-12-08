import prisma from "@packages/libs/prisma";
import { NextFunction, Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { DEFAULT_PROFILE_IMAGE, DEFAULT_COVER_IMAGE, stockFilterFromQuery } from "./shared";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import { visibleShopIds } from "../../utils/shop-visibility";
import { topShopWhere } from "../../utils/shop-visibility-filters";
import { notDeletedOptional, withProductNotDeleted } from "@packages/libs/mongo/unset";
import {
  NET_MONEY_SELECT,
  netRevenueOf,
  netSaleOrderWhere,
  saleOrderWhere,
} from "@packages/utils/order-status";
import { orderedImages } from "@packages/libs/mongo/images-order";

// top shops
export const topShops = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    // Only money that actually arrived counts as a sale.
    // Net of refunds, and therefore a ranking the database cannot do: the figure
    // is total minus refundedMinor per row, and _sum cannot subtract a second
    // column. A shop that refunded everything drops out of the list rather than
    // ranking on money it gave back, which is what a dashboard showing net
    // beside a gross ranking would contradict.
    const salesRows = await prisma.orders.findMany({
      where: {
        shopId: { not: undefined },
        // Only money that actually arrived counts; the lowercase values this
        // list used to carry are never written to an order.
        ...netSaleOrderWhere(),
      },
      select: {
        shopId: true,
        total: true,
        refundedMinor: true,
        refundStatus: true,
        refundUnattributedAt: true,
      },
    });
    const netByShop = new Map<string, number>();
    for (const row of salesRows) {
      const shopId = row.shopId as string;
      netByShop.set(shopId, (netByShop.get(shopId) ?? 0) + netRevenueOf(row));
    }
    const topShopIds = [...netByShop.entries()]
      .filter(([, net]) => net > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([shopId]) => shopId);
    const shops = await prisma.shops.findMany({
      where: topShopWhere(topShopIds),
      select: {
        id: true,
        name: true,
        avatar: true,
        coverBanner: true,
        address: true,
        ratings: true,
        category: true,
        _count: { select: { followers: true } },
      },
    });

    // The same net figure the ranking was built from, so the card's total and
    // the order of the list cannot disagree.
    const salesMap = Object.fromEntries(netByShop);
    const enrichedShops = shops.map((shop) => {
      return {
        ...shop,
        avatar: shop.avatar?.url || DEFAULT_PROFILE_IMAGE,
        coverBanner: shop.coverBanner || DEFAULT_COVER_IMAGE,
        followersCount: shop._count.followers,
        totalSales: salesMap[shop.id] || 0,
      };
    });
    return res.status(200).json({ shops: enrichedShops });
  } catch (error) {
    return next(error);
  }
};

export const getBestSellersByCategory = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const category = req.query.category as string;
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 8, 100));

    const products = await prisma.products.findMany({
      where: withProductNotDeleted({
        status: "Active",
        // A product is only public when its shop is (same rule as the listings).
        shopId: { in: await visibleShopIds() },
        ...(category && category !== "All" ? { category: category } : {}),
      }),
      orderBy: {
        totalSales: "desc",
      },
      take: limit,
      include: {
        images: orderedImages,
        Shop: {
          include: {
            avatar: true,
          },
        },
      },
    });

    return res.status(200).json({ products });
  } catch (err) {
    return next(err);
  }
};

export const getThreeProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const products = await prisma.products.findMany({
      where: withProductNotDeleted({
        status: "Active",
        shopId: { in: await visibleShopIds() },
      }),
      take: 3,
      orderBy: {
        createdAt: "desc",
      },
      include: {
        Shop: {
          include: {
            avatar: true,
          },
        },
        images: orderedImages,
      },
    });

    return res.status(200).json({ products });
  } catch (err) {
    return next(err);
  }
};

export const getNewProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { category, limit = 10 } = req.query;

    const products = await prisma.products.findMany({
      where: withProductNotDeleted({
        status: "Active",
        shopId: { in: await visibleShopIds() },
        ...(category && category !== "All"
          ? { category: category as string }
          : {}),
      }),
      orderBy: {
        createdAt: "desc",
      },
      take: Math.max(1, Math.min(parseInt(limit as string) || 10, 100)),
      include: {
        images: orderedImages,
        Shop: {
          include: {
            avatar: true,
          },
        },
      },
    });

    res.status(200).json({ products });
  } catch (error) {
    return next(error);
  }
};

// trending products (most sold this week + all other products)
export const getTrendingProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      categories,
      colors,
      sizes,
      status,
      priceRange,
      page = "1",
      limit = "12",
      sort = "trending",
      search,
    } = req.query;

    const pageNum = Math.max(1, parseInt(page as string) || 1);
    const limitNum = Math.max(1, Math.min(parseInt(limit as string) || 12, 100));
    const offset = (pageNum - 1) * limitNum;

    const now = new Date();
    const startOfWeek = new Date(now);
    const daysSinceLastFriday = (now.getDay() + 2) % 7;
    startOfWeek.setDate(now.getDate() - daysSinceLastFriday);
    startOfWeek.setHours(0, 0, 0, 0);

    const last30Days = new Date(now);
    last30Days.setDate(now.getDate() - 30);
    last30Days.setHours(0, 0, 0, 0);

    // What sold this week, so the badge on a product says the same thing the money
    // figures say: a unit that came back did not sell (row 940).
    //
    // `saleOrderWhere` matches the status money arrives under, and a refunded order
    // keeps that status - the constant says so itself (order-status.ts:64-70: any
    // figure filtered by it still includes money that was given back, and the
    // question is open). A badge is the smallest version of that figure, so the
    // question is answered here instead of being left standing: an order that kept
    // nothing contributes no units. An order that kept something still counts all of
    // its units, because the badge answers "did people buy this" and a partial
    // refund says they did.
    const salesData = await prisma.order_items.findMany({
      where: {
        createdAt: {
          gte: startOfWeek,
        },
        order: saleOrderWhere(),
      },
      include: {
        order: {
          select: {
            status: true,
            createdAt: true,
            // The money columns netRevenueOf reads, so a fully refunded order's
            // units can be told apart from a kept one's.
            ...NET_MONEY_SELECT,
          },
        },
      },
    });

    const salesMap = new Map();
    salesData.forEach((item) => {
      // A line the query returned without its order cannot be placed on one, and an
      // order that kept nothing sold nothing. Either way the unit does not count.
      if (!item.order || netRevenueOf(item.order) <= 0) return;
      const productId = item.productId;
      const currentQuantity = salesMap.get(productId) || 0;
      salesMap.set(productId, currentQuantity + item.quantity);
    });

    const filterConditions: any = {
    };

    // Repeated query params arrive as arrays; String() joins them back with
    // commas, which is what the split below expects.
    if (categories) {
      const categoryArray = String(categories)
        .split(",")
        .map((cat) => cat.trim());
      filterConditions.category = { in: categoryArray };
    }

    if (colors) {
      const colorArray = String(colors)
        .split(",")
        .map((color) => color.trim());
      filterConditions.colors = { hasSome: colorArray };
    }

    if (sizes) {
      const sizeArray = String(sizes).split(",").map((size) => size.trim());
      filterConditions.sizes = { hasSome: sizeArray };
    }

    // Only live products belong in the public catalog. The "status" query
    // value is the UI availability filter, not the product status enum, so it
    // must never reach the status field.
    filterConditions.status = "Active";
    // Same rule as every other storefront read in this service: a product is
    // public only when its shop is. Without it a blocked, unverified or deleted
    // seller's products sat in the trending rail on the homepage.
    filterConditions.shopId = { in: await visibleShopIds() };

    const stockFilter = stockFilterFromQuery(status);
    if (stockFilter) Object.assign(filterConditions, stockFilter);

    if (search) {
      const term = String(Array.isArray(search) ? search[0] : search).slice(0, 200);
      const termRx = escapeRegex(term);
      filterConditions.OR = [
        { title: { contains: termRx, mode: "insensitive" } },
        { short_description: { contains: termRx, mode: "insensitive" } },
        { detailed_description: { contains: termRx, mode: "insensitive" } },
        { tags: { hasSome: [term.toLowerCase()] } },
      ];
    }

    if (priceRange) {
      const [minPrice, maxPrice] = String(Array.isArray(priceRange) ? priceRange[0] : priceRange)
        .split(",")
        .map(Number);
      if (!isNaN(minPrice) && !isNaN(maxPrice)) {
        filterConditions.AND = [
          {
            OR: [
              { sale_price: { gte: minPrice, lte: maxPrice } },
              {
                AND: [
                  { OR: [{ sale_price: null }, { sale_price: { isSet: false } }] },
                  { regular_price: { gte: minPrice, lte: maxPrice } },
                ],
              },
            ],
          },
        ];
      }
    }

    const productInclude = {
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
    } as const;

    const totalProducts = await prisma.products.count({
      where: withProductNotDeleted(filterConditions),
    });

    const isTrendingSort = sort === "trending" || sort === "popular";
    let pageProducts: Awaited<ReturnType<typeof prisma.products.findMany>>;

    if (isTrendingSort) {
      const matching = await prisma.products.findMany({
        where: withProductNotDeleted(filterConditions),
        select: {
          id: true,
          createdAt: true,
        },
      });

      const sortedIds = [...matching]
        .sort((a, b) => {
          const aSales = salesMap.get(a.id) || 0;
          const bSales = salesMap.get(b.id) || 0;
          if (aSales !== bSales) return bSales - aSales;
          return (
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
          );
        })
        .map((p) => p.id);

      const pageIds = sortedIds.slice(offset, offset + limitNum);
      const fetched =
        pageIds.length > 0
          ? await prisma.products.findMany({
              where: { id: { in: pageIds } },
              include: productInclude,
            })
          : [];
      const byId = new Map(fetched.map((p) => [p.id, p]));
      pageProducts = pageIds
        .map((id) => byId.get(id))
        .filter((p): p is NonNullable<typeof p> => p != null);
    } else {
      let orderBy: Prisma.productsOrderByWithRelationInput = {
        createdAt: "desc",
      };
      switch (sort) {
        case "price-low":
          orderBy = { sale_price: "asc" };
          break;
        case "price-high":
          orderBy = { sale_price: "desc" };
          break;
        case "newest":
          orderBy = { createdAt: "desc" };
          break;
        case "average":
          orderBy = { ratings: "desc" };
          break;
        default:
          orderBy = { createdAt: "desc" };
      }

      pageProducts = await prisma.products.findMany({
        where: withProductNotDeleted(filterConditions),
        include: productInclude,
        skip: offset,
        take: limitNum,
        orderBy,
      });
    }

    const productsWithDefaults = pageProducts.map((product: any) => ({
      ...product,
      Shop: {
        ...product.Shop,
        avatar: {
          url: product.Shop?.avatar?.url || DEFAULT_PROFILE_IMAGE,
        },
      },
    }));

    const productsWithTrendingData = productsWithDefaults.map((product) => ({
      ...product,
      weeklySales: salesMap.get(product.id) || 0,
      isTrending: (salesMap.get(product.id) || 0) > 0,
    }));

    const totalPages = Math.ceil(totalProducts / limitNum);

    const matchingIds = await prisma.products.findMany({
      where: withProductNotDeleted(filterConditions),
      select: { id: true },
    });
    const trendingCount = matchingIds.filter(
      (p) => (salesMap.get(p.id) || 0) > 0,
    ).length;
    // A unit count and not money, whatever the field name says: it sums the
    // quantities above. Nothing in the tree reads it, so the name is a trap for the
    // next reader rather than a wrong number on a screen; renaming a response field
    // is a separate change from this one.
    const totalWeeklySales = Array.from(salesMap.values()).reduce(
      (sum, sales) => sum + sales,
      0,
    );

    const topTrendingIds = [...salesMap.entries()]
      .filter(([, qty]) => qty > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([id]) => id);

    const topTrendingRows =
      topTrendingIds.length > 0
        ? await prisma.products.findMany({
            where: {
              AND: [notDeletedOptional, filterConditions, { id: { in: topTrendingIds } }],
            },
            select: { id: true, title: true },
          })
        : [];

    const topTrendingProducts = topTrendingIds
      .map((id) => {
        const row = topTrendingRows.find((p) => p.id === id);
        if (!row) return null;
        return {
          id: row.id,
          title: row.title,
          weeklySales: salesMap.get(id) || 0,
        };
      })
      .filter((p): p is NonNullable<typeof p> => p != null);

    return res.status(200).json({
      products: productsWithTrendingData,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalProducts,
        limit: limitNum,
        hasNextPage: pageNum < totalPages,
        hasPrevPage: pageNum > 1,
      },
      trending: {
        weekStart: startOfWeek.toISOString(),
        trendingProductsCount: trendingCount,
        totalWeeklySales,
        topTrendingProducts,
      },
    });
  } catch (error) {
    console.error("Error fetching trending products:", error);
    return next(error);
  }
};

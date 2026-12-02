import prisma from "@packages/libs/prisma";
import { NextFunction, Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { DEFAULT_PROFILE_IMAGE, DEFAULT_COVER_IMAGE } from "./shared";

// top shops
export const topShops = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const salesAgg = await prisma.orders.groupBy({
      by: ["shopId"],
      _sum: { total: true },
      orderBy: { _sum: { total: "desc" } },
      take: 10,
      where: { shopId: { not: undefined } },
    });
    const topShopIds = salesAgg.map((s) => s.shopId as string);
    const shops = await prisma.shops.findMany({
      where: {
        id: { in: topShopIds },
      },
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

    const salesMap = Object.fromEntries(
      salesAgg.map((s) => [s.shopId, s._sum?.total ?? 0]),
    );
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
    const limit = Math.min(parseInt(req.query.limit as string) || 8, 100);

    const products = await prisma.products.findMany({
      where: {
        isDeleted: false,
        status: "Active",
        ...(category && category !== "All" ? { category: category } : {}),
      },
      orderBy: {
        totalSales: "desc",
      },
      take: limit,
      include: {
        images: true,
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
      where: {
        isDeleted: false,
        status: "Active",
      },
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
        images: true,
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
      where: {
        isDeleted: false,
        status: "Active",
        ...(category && category !== "All"
          ? { category: category as string }
          : {}),
      },
      orderBy: {
        createdAt: "desc",
      },
      take: parseInt(limit as string),
      include: {
        images: true,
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

function calculateSimilarity(str1: string, str2: string): number {
  const matrix = [];
  const len1 = str1.length;
  const len2 = str2.length;

  for (let i = 0; i <= len2; i++) {
    matrix[i] = [i];
  }

  for (let j = 0; j <= len1; j++) {
    matrix[0][j] = j;
  }

  for (let i = 1; i <= len2; i++) {
    for (let j = 1; j <= len1; j++) {
      if (str2.charAt(i - 1) === str1.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1,
        );
      }
    }
  }

  const maxLen = Math.max(len1, len2);
  return ((maxLen - matrix[len2][len1]) / maxLen) * 100;
}

const synonymsMap: Record<string, string[]> = {
  handmade: ["artisan", "craft", "handcrafted", "homemade", "custom"],
  jewelry: ["jewellery", "accessories", "ornaments"],
  clothing: ["apparel", "garments", "wear", "fashion"],
  art: ["artwork", "painting", "drawing", "creative"],
  home: ["house", "decor", "decoration", "interior"],
  vintage: ["retro", "antique", "classic", "old"],
  wooden: ["wood", "timber", "oak", "pine"],
  ceramic: ["pottery", "clay", "porcelain"],
};

function expandQueryWithSynonyms(query: string): string[] {
  const words = query.toLowerCase().split(" ");
  const expandedTerms = [query.toLowerCase()];

  words.forEach((word) => {
    Object.entries(synonymsMap).forEach(([key, synonyms]) => {
      if (synonyms.includes(word) || key === word) {
        expandedTerms.push(...synonyms, key);
      }
    });
  });

  return [...new Set(expandedTerms)];
}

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

    const pageNum = parseInt(page as string) || 1;
    const limitNum = Math.min(parseInt(limit as string) || 12, 100);
    const offset = (pageNum - 1) * limitNum;

    const now = new Date();
    const startOfWeek = new Date(now);
    const daysSinceLastFriday = (now.getDay() + 2) % 7;
    startOfWeek.setDate(now.getDate() - daysSinceLastFriday);
    startOfWeek.setHours(0, 0, 0, 0);

    const last30Days = new Date(now);
    last30Days.setDate(now.getDate() - 30);
    last30Days.setHours(0, 0, 0, 0);

    const salesData = await prisma.order_items.findMany({
      where: {
        createdAt: {
          gte: startOfWeek,
        },
        order: {
          status: {
            in: ["Paid", "completed", "delivered", "shipped"],
          },
        },
      },
      include: {
        order: {
          select: {
            status: true,
            createdAt: true,
          },
        },
      },
    });

    const salesMap = new Map();
    salesData.forEach((item) => {
      const productId = item.productId;
      const currentQuantity = salesMap.get(productId) || 0;
      salesMap.set(productId, currentQuantity + item.quantity);
    });

    const filterConditions: any = {
      isDeleted: false,
    };

    if (categories) {
      const categoryArray = (categories as string)
        .split(",")
        .map((cat) => cat.trim());
      filterConditions.category = { in: categoryArray };
    }

    if (colors) {
      const colorArray = (colors as string)
        .split(",")
        .map((color) => color.trim());
      filterConditions.colors = { hasSome: colorArray };
    }

    if (sizes) {
      const sizeArray = (sizes as string).split(",").map((size) => size.trim());
      filterConditions.sizes = { hasSome: sizeArray };
    }

    if (status) {
      const statusArray = (status as string).split(",").map((s) => s.trim());
      filterConditions.status = { in: statusArray };
    }

    if (search) {
      filterConditions.OR = [
        { title: { contains: search as string, mode: "insensitive" } },
        { description: { contains: search as string, mode: "insensitive" } },
        { tags: { hasSome: [(search as string).toLowerCase()] } },
      ];
    }

    if (priceRange) {
      const [minPrice, maxPrice] = (priceRange as string)
        .split(",")
        .map(Number);
      if (!isNaN(minPrice) && !isNaN(maxPrice)) {
        filterConditions.AND = [
          {
            OR: [
              { sale_price: { gte: minPrice, lte: maxPrice } },
              {
                AND: [
                  { sale_price: null },
                  { regular_price: { gte: minPrice, lte: maxPrice } },
                ],
              },
            ],
          },
        ];
      }
    }

    const productInclude = {
      images: true,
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
      where: filterConditions,
    });

    const isTrendingSort = sort === "trending" || sort === "popular";
    let pageProducts: Awaited<ReturnType<typeof prisma.products.findMany>>;

    if (isTrendingSort) {
      const matching = await prisma.products.findMany({
        where: filterConditions,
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
        where: filterConditions,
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
      where: filterConditions,
      select: { id: true },
    });
    const trendingCount = matchingIds.filter(
      (p) => (salesMap.get(p.id) || 0) > 0,
    ).length;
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
              AND: [filterConditions, { id: { in: topTrendingIds } }],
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

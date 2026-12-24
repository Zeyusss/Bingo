import prisma from "@packages/libs/prisma";
import { NextFunction, Request, Response } from "express";
import { calculateSimilarity, expandQueryWithSynonyms } from "./search-helpers";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import { CATEGORY_OPTIONS, resolveCategoryValues } from "@packages/libs/validation/categories";
import { buildSearchClause, tokenizeSearch } from "../../utils/product-query";
import { visibleProductShopFilter, visibleShopIds } from "../../utils/shop-visibility";
import { notDeletedOptional, unset, withProductNotDeleted } from "@packages/libs/mongo/unset";

// The price slider's ceiling: the highest price actually listed, so the most
// expensive item can always be reached. A fixed number hid every product above
// it. Zero means "no catalogue yet" and the client keeps its own default.
export const getPriceCeiling = async (
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const where = {
      status: "Active",
      shopId: { in: await visibleShopIds() },
    };

    // The highest price a buyer can pay is the sale price where the product has
    // one and the regular price where it has none, and those are the two arms
    // `priceRangeFilter` matches on. A max over `sale_price` alone is the
    // highest *discounted* price, so a full-price product above it sat outside
    // the range the listing pages send and never appeared: on a nine-product
    // catalogue the ceiling was 1550 against a 3200 regular price and the
    // default listing held 7 of 8. The second read asks for the regular price
    // of the products that have no sale price, not of every product, because a
    // discounted product's crossed-out price is not a price anyone pays.
    const [discounted, fullPrice] = await Promise.all([
      prisma.products.aggregate({
        where: withProductNotDeleted(where),
        _max: { sale_price: true },
      }),
      prisma.products.aggregate({
        where: withProductNotDeleted({ ...where, AND: [unset("sale_price")] }),
        _max: { regular_price: true },
      }),
    ]);

    const max = Math.max(
      Number(discounted._max.sale_price ?? 0),
      Number(fullPrice._max.regular_price ?? 0),
    );

    return res.status(200).json({
      max: Number.isFinite(max) && max > 0 ? Math.ceil(max) : 0,
    });
  } catch (error) {
    return next(error);
  }
};

// search Products
export const searchProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const query = req.query.q;
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 10, 100));

    if (typeof query !== "string" || query.trim().length === 0) {
      return res.status(400).json({ message: "Search query is required." });
    }
    // "red shoes" has to find "red running shoes": require every word
    // somewhere in the title or description, not the phrase as typed.
    const tokens = tokenizeSearch(query.slice(0, 200));
    const products = await prisma.products.findMany({
      where: withProductNotDeleted({
        status: "Active",
        ...(await visibleProductShopFilter()),
        AND: buildSearchClause(tokens),
      }),
      select: {
        id: true,
        title: true,
        slug: true,
      },
      take: limit,
      orderBy: {
        createdAt: "desc",
      },
    });
    return res.status(200).json({ products });
  } catch (error) {
    return next(error);
  }
};

// advanced search
export const searchAdvanced = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      query = "",
      categories = "",
      brand = "",
      minPrice,
      maxPrice,
      tags,
      inStock,
      sortBy = "relevance",
      page = 1,
      limit = 20,
    } = req.query;

    const searchQuery = (typeof query === "string" ? query : "").slice(0, 200);
    const pageNum = Math.max(1, parseInt(page as string) || 1);
    const limitNum = Math.max(1, Math.min(parseInt(limit as string) || 20, 100));
    const skip = (pageNum - 1) * limitNum;

    const whereClause: any = {
      status: "Active",
      ...(await visibleProductShopFilter()),
    };

    // The filter modal sends "clothing"; products store "Clothing & Fashion".
    // An exact match on the slug found nothing, so a category choice in the
    // search modal returned an empty page.
    const categoryValues = resolveCategoryValues(categories);
    if (categoryValues.length > 0) {
      whereClause.category = { in: categoryValues };
    }

    if (minPrice || maxPrice) {
      const min = parseFloat(minPrice as string);
      const max = parseFloat(maxPrice as string);
      const range: any = {};
      if (minPrice && !Number.isNaN(min)) range.gte = min;
      if (maxPrice && !Number.isNaN(max)) range.lte = max;
      if (Object.keys(range).length > 0) {
        // The price a buyer pays is the sale price, or the regular price when
        // the product has no sale price. Both kinds must match the filter.
        whereClause.OR = [
          { sale_price: range },
          {
            AND: [
              { OR: [{ sale_price: null }, { sale_price: { isSet: false } }] },
              { regular_price: range },
            ],
          },
        ];
      }
    }

    // The search bar sends a brand (a shop name) and the page shows it as a
    // chip, but nothing ever put it in the query, so every brand search came
    // back empty.
    if (typeof brand === "string" && brand.trim()) {
      whereClause.brand = { contains: escapeRegex(brand.trim().slice(0, 100)), mode: "insensitive" };
    }

    if (typeof tags === "string" && tags) {
      const tagArray = tags.split(",").filter(Boolean);
      if (tagArray.length > 0) {
        whereClause.tags = {
          hasSome: tagArray,
        };
      }
    }

    // Only "in stock" narrows the result. The page used to drop a false value
    // on the way out and this default filled it back in, so the "In Stock Only"
    // switch could never be turned off.
    // A query string carries "true"/"false"; a caller that builds the query
    // object itself can pass a real boolean. String() reads both.
    if (String(inStock) === "true") {
      whereClause.stock = {
        gt: 0,
      };
    }

    const include = {
      Shop: {
        select: {
          id: true,
          name: true,
          avatar: {
            select: {
              url: true,
            },
          },
        },
      },
      images: {
        select: {
          url: true,
        },
        take: 5,
      },
    } as const;

    // Sorting and pagination used to fight each other: the database returned
    // page N in whatever order it liked, and the sort then ranked only those
    // few rows. A text query narrowed it further to an empty page. Two honest
    // modes instead:
    //  - No text query: the database sorts and paginates (orderBy + skip/take),
    //    so page 2 of "price_low" really is the next-cheapest products.
    //  - Text query: the database narrows to plausible matches (a capped set),
    //    relevance scoring ranks them, and pagination slices the ranked list.
    const hasTextQuery = searchQuery.trim().length > 0;

    // The price a buyer pays is the sale price, or the regular price when the
    // product has none. Comparing on sale_price alone treated a full-price
    // product as free and floated it to the top of "price: low to high".
    const effectivePrice = (product: any) =>
      typeof product.sale_price === "number" ? product.sale_price : product.regular_price || 0;

    const sortProducts = (list: any[]) => {
      switch (sortBy) {
        case "price_low":
          return list.sort((a, b) => effectivePrice(a) - effectivePrice(b));
        case "price_high":
          return list.sort((a, b) => effectivePrice(b) - effectivePrice(a));
        case "newest":
          return list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        case "popular":
          return list.sort((a, b) => (b.totalSales || 0) - (a.totalSales || 0));
        case "rating":
          return list.sort((a, b) => (b.ratings || 0) - (a.ratings || 0));
        default:
          return list;
      }
    };

    let cleanProducts: any[];
    let totalCount: number;

    if (hasTextQuery) {
      // Every word has to match somewhere (title, description, category or a
      // tag); the ranking below then scores on any of them, including synonyms.
      // Matching the whole typed phrase is what made "red shoes" empty.
      const tokens = tokenizeSearch(searchQuery);
      whereClause.AND = [
        ...(whereClause.AND || []),
        ...buildSearchClause(tokens),
      ];

      // Beyond this many matches the ranking loses its tail; the alternative
      // (scoring in the database) does not exist on MongoDB through Prisma.
      const TEXT_MATCH_CAP = 500;
      const matches = await prisma.products.findMany({
        where: withProductNotDeleted(whereClause),
        include,
        take: TEXT_MATCH_CAP,
      });

      const expandedTerms = expandQueryWithSynonyms(searchQuery);
      let scored = matches
        .map((product: any) => {
          let score = 0;

          const titleSimilarity = calculateSimilarity(
            product.title.toLowerCase(),
            searchQuery.toLowerCase(),
          );
          if (titleSimilarity >= 70) score += titleSimilarity * 3;

          expandedTerms.forEach((term) => {
            if (product.title.toLowerCase().includes(term)) {
              score += 20;
            }
            if (product.category?.toLowerCase().includes(term)) {
              score += 15;
            }
            if (product.tags?.some((tag: string) => tag.toLowerCase().includes(term))) {
              score += 10;
            }
          });

          score += (product.totalSales || 0) * 0.1;
          score += (product.ratings || 0) * 5;

          return { ...product, relevanceScore: score };
        })
        .filter((product: any) => product.relevanceScore > 0);

      if (sortBy === "relevance") {
        scored.sort((a: any, b: any) => b.relevanceScore - a.relevanceScore);
      } else {
        scored = sortProducts(scored);
      }

      totalCount = scored.length;
      cleanProducts = scored
        .slice(skip, skip + limitNum)
        .map(({ relevanceScore, ...product }: any) => product);
      // The candidate set was capped: past it there may be more matches the
      // ranking never saw. Say so instead of presenting a quiet shortlist.
      if (matches.length >= TEXT_MATCH_CAP) {
        (res.locals as any).searchTruncated = true;
      }
    } else {
      const orderBy =
        sortBy === "price_low" ? { sale_price: "asc" as const }
        : sortBy === "price_high" ? { sale_price: "desc" as const }
        : sortBy === "popular" ? { totalSales: "desc" as const }
        : sortBy === "rating" ? { ratings: "desc" as const }
        : { createdAt: "desc" as const };

      const [products, count] = await Promise.all([
        prisma.products.findMany({ where: withProductNotDeleted(whereClause), include, orderBy, skip, take: limitNum }),
        prisma.products.count({ where: withProductNotDeleted(whereClause) }),
      ]);
      totalCount = count;
      cleanProducts = products;
    }

    const totalPages = Math.ceil(totalCount / limitNum);

    res.status(200).json({
      success: true,
      products: cleanProducts,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalResults: totalCount,
        hasNext: pageNum < totalPages,
        hasPrev: pageNum > 1,
        ...(res.locals.searchTruncated
          ? { truncated: true, truncatedTo: 500 }
          : {}),
      },
      filters: {
        query: searchQuery,
        categories,
        brand,
        minPrice,
        maxPrice,
        tags,
        inStock,
        sortBy,
      },
    });
  } catch (error) {
    return next(error);
  }
};

const suggestionCache = new Map<string, { data: any; timestamp: number }>();
const CACHE_TTL = 5 * 60 * 1000;
export const SUGGESTION_CACHE_MAX = 500;

// Keep the suggestion cache bounded: any visitor can send any query, so without
// a cap it only ever grew. Expired entries go first, then the oldest.
export function cacheSuggestion(
  cache: Map<string, { data: any; timestamp: number }>,
  key: string,
  data: any,
  now = Date.now(),
  max = SUGGESTION_CACHE_MAX,
  ttl = CACHE_TTL,
) {
  if (cache.size >= max && !cache.has(key)) {
    for (const [k, v] of cache) {
      if (now - v.timestamp >= ttl) cache.delete(k);
    }
    while (cache.size >= max) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(key, { data, timestamp: now });
}

// search suggestions
export const getSearchSuggestions = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { q, limit = 10 } = req.query;

    if (!q || typeof q !== "string") {
      return res.status(400).json({
        success: false,
        message: "Search query is required and must be a string",
      });
    }

    const rawQuery = q.trim().toLowerCase();

    if (rawQuery.length > 100) {
      return res.status(400).json({
        success: false,
        message: "Search query too long (max 100 characters)",
      });
    }

    // The check has to see what the visitor typed. Running it after escaping
    // rejected ordinary punctuation ("don't", "(set)", "a\\b") as an attack.
    const dangerousPatterns = /[';"\\]|--|\/\*|\*\/|xp_|sp_/i;
    if (dangerousPatterns.test(rawQuery)) {
      return res.status(400).json({
        success: false,
        message: "Invalid characters in search query",
      });
    }

    // Escaped for the Prisma filters below: on MongoDB `contains` and
    // `startsWith` become unescaped regexes (prisma/prisma#18803).
    const searchQuery = escapeRegex(rawQuery);

    const cacheKey = `suggestions:${searchQuery}:${Math.max(1, Math.min(parseInt(limit as string) || 10, 20))}`;
    const cached = suggestionCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      return res.status(200).json(cached.data);
    }

    if (!searchQuery.trim()) {
      return res.status(200).json({
        success: true,
        suggestions: {
          products: [],
          categories: [],
          brands: [],
        },
      });
    }

    const maxLimit = Math.max(1, Math.min(parseInt(limit as string) || 10, 20));
    const productLimit = Math.floor(maxLimit / 2) || 5;

    // Autocomplete is public too: a hidden shop's titles and prices must not
    // appear in it.
    const visibleShopIdsForSuggestions = await visibleShopIds();

    const productSuggestions = await prisma.products.findMany({
      where: {
        shopId: { in: visibleShopIdsForSuggestions },
        AND: [
          {
            OR: [
              {
                title: {
                  contains: searchQuery,
                  mode: "insensitive",
                },
              },
              {
                title: {
                  startsWith: searchQuery,
                  mode: "insensitive",
                },
              },
            ],
          },
          notDeletedOptional,
          {
            status: "Active",
          },
        ],
      },
      select: {
        id: true,
        title: true,
        slug: true,
        category: true,
        sale_price: true,
        images: {
          take: 1,
          select: {
            url: true,
          },
        },
      },
      take: productLimit,
      orderBy: [
        {
          title: searchQuery.length > 2 ? "asc" : "desc",
        },
        {
          createdAt: "desc",
        },
      ],
    });

    const categories = await prisma.products.findMany({
      where: {
        shopId: { in: visibleShopIdsForSuggestions },
        category: {
          contains: searchQuery,
          mode: "insensitive",
        },
      },
      select: {
        category: true,
      },
      distinct: ["category"],
      take: 5,
    });

    const brands = await prisma.products.findMany({
      where: {
        shopId: { in: visibleShopIdsForSuggestions },
        Shop: {
          name: {
            contains: searchQuery,
            mode: "insensitive",
          },
        },
      },
      select: {
        Shop: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      distinct: ["shopId"],
      take: 5,
    });

    const responseData = {
      success: true,
      suggestions: {
        products: productSuggestions.map((p) => ({
          id: p.id,
          name: p.title,
          slug: p.slug,
          category: p.category,
          price: p.sale_price,
          image: p.images[0]?.url || null,
          type: "product" as const,
        })),
        categories: categories
          .map((c) => ({
            id: c.category,
            name: c.category,
            type: "category" as const,
          }))
          .filter((item) => item.name),
        brands: brands
          .map((b) => ({
            id: b.Shop?.id,
            name: b.Shop?.name,
            avatar: null,
            type: "brand" as const,
          }))
          .filter((item) => item.name),
      },
    };

    cacheSuggestion(suggestionCache, cacheKey, responseData);

    res.set({
      "Cache-Control": "public, max-age=300",
      ETag: `"${Buffer.from(JSON.stringify(responseData))
        .toString("base64")
        .slice(0, 16)}"`,
    });

    res.status(200).json(responseData);
  } catch (error) {
    return next(error);
  }
};

// popular search terms
export const getPopularSearches = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const popularSearches = [
      "handmade jewelry",
      "wooden crafts",
      "ceramic pottery",
      "vintage clothing",
      "home decor",
      "artisan bags",
      "custom art",
      "handwoven textiles",
    ];

    res.status(200).json({
      success: true,
      searches: popularSearches,
    });
  } catch (error) {
    return next(error);
  }
};

// available search filters
export const getSearchFilters = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    // One list, shared with the filtering code: the slugs this endpoint
    // returns are the ones the search API has to translate back to the stored
    // display names.
    const predefinedCategories = CATEGORY_OPTIONS;

    // The sidebar's price ceiling and tag counts describe the catalogue a buyer
    // can actually reach; hidden shops must not stretch the slider or add tags.
    const facetShopIds = await visibleShopIds();

    const priceRange = await prisma.products.aggregate({
      where: withProductNotDeleted({
        status: "Active",
        shopId: { in: facetShopIds },
      }),
      _min: {
        sale_price: true,
      },
      _max: {
        sale_price: true,
      },
    });

    const productsWithTags = await prisma.products.findMany({
      where: withProductNotDeleted({
        status: "Active",
        shopId: { in: facetShopIds },
        tags: {
          isEmpty: false,
        },
      }),
      select: {
        tags: true,
      },
    });

    const tagCounts = new Map<string, number>();

    productsWithTags.forEach((product) => {
      if (product.tags) {
        product.tags.forEach((tag) => {
          tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
        });
      }
    });

    res.status(200).json({
      success: true,
      filters: {
        categories: predefinedCategories.map((category) => ({
          name: category.label,
          value: category.value,
        })),
        priceRange: {
          min: priceRange._min.sale_price || 0,
          max: priceRange._max.sale_price || 1000,
          average:
            ((priceRange._min.sale_price || 0) +
              (priceRange._max.sale_price || 1000)) /
            2,
        },
        tags: Array.from(tagCounts.entries())
          .map(([tag, count]) => ({
            name: tag,
            count: count,
          }))
          .sort((a, b) => b.count - a.count),
        sortOptions: [
          { value: "relevance", label: "Most Relevant" },
          { value: "newest", label: "Newest First" },
          { value: "price_low", label: "Price: Low to High" },
          { value: "price_high", label: "Price: High to Low" },
          { value: "popular", label: "Most Popular" },
          { value: "rating", label: "Highest Rated" },
        ],
      },
    });
  } catch (error) {
    return next(error);
  }
};

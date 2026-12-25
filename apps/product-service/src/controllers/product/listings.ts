import prisma from "@packages/libs/prisma";
import { NextFunction, Request, Response } from "express";
import { Prisma } from "@prisma/client";
import {
  listFromQuery,
  priceRangeFilter,
  stockFilterFromQuery,
} from "./shared";
import { visibleProductShopFilter, visibleShopIds } from "../../utils/shop-visibility";
import { resolveCategoryValues } from "@packages/libs/validation/categories";
import { buildProductSortOrder, buildSearchClause, tokenizeSearch } from "../../utils/product-query";
import { publicShopAndClause } from "../../utils/shop-visibility-filters";
import { notDeletedOptional, withProductNotDeleted } from "@packages/libs/mongo/unset";
import { orderedImages } from "@packages/libs/mongo/images-order";

// get All Products
export const getAllProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 20, 100));
    const skip = (page - 1) * limit;
    const type = req.query.type;

    // On Mongo an optional date that was never written is absent, not null,
    // and a plain null filter matches nothing (same lesson as the shop restore),
    // which would hide every non-event product from the main listing.
    // Annotated: a bare object literal widens status to string, which Prisma's
    // generated productsWhereInput does not accept.
    const baseFilter: Prisma.productsWhereInput = {
      status: "Active",
      ...(await visibleProductShopFilter()),
      AND: [
        notDeletedOptional,
        { OR: [{ starting_date: null }, { starting_date: { isSet: false } }] },
        { OR: [{ ending_date: null }, { ending_date: { isSet: false } }] },
      ],
    };

    const orderBy: Prisma.productsOrderByWithRelationInput =
      type === "latest"
        ? { createdAt: "desc" as Prisma.SortOrder }
        : { totalSales: "desc" as Prisma.SortOrder };

    const [products, total, top10Products] = await Promise.all([
      prisma.products.findMany({
        skip,
        take: limit,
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
        where: baseFilter,
        orderBy,
      }),
      prisma.products.count({ where: baseFilter }),
      prisma.products.findMany({
        take: 10,
        where: baseFilter,
        orderBy,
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
    ]);
    res.status(200).json({
      products,
      top10By: type === "latest" ? "latest" : "topSales",
      top10Products,
      total,
      currentPage: page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    return next(error);
  }
};

// get All Events
export const getAllEvents = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 20, 100));
    const skip = (page - 1) * limit;

    const baseFilter: Prisma.productsWhereInput = {
      AND: [
        { starting_date: { not: null } },
        { ending_date: { not: null } },
        notDeletedOptional,
        { status: "Active" },
      ],
      // A product is public only when its shop is, the same rule the sibling
      // listings apply; without it a blocked or unverified seller's events sat
      // in the storefront's offers listing.
      shopId: { in: await visibleShopIds() },
    };

    const [events, total, top10BySales] = await Promise.all([
      prisma.products.findMany({
        skip,
        take: limit,
        include: {
          images: orderedImages,
          Shop: {
            include: {
              avatar: true,
            },
          },
        },
        where: baseFilter,
        orderBy: {
          totalSales: "desc",
        },
      }),
      prisma.products.count({ where: baseFilter }),
      prisma.products.findMany({
        take: 10,
        where: baseFilter,
        orderBy: {
          totalSales: "desc",
        },
      }),
    ]);
    res.status(200).json({
      events,
      top10BySales,
      total,
      currentPage: page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    return next(error);
  }
};

//get filtered products
export const getFilteredProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      priceRange = [0, 10000],
      categories = [],
      colors = [],
      sizes = [],
      page = 1,
      limit = 12,
      status = [],
      inStock,
      sort,
      search,
    } = req.query;

    const parsedPriceRange =
      typeof priceRange === "string"
        ? priceRange.split(",").map((v, i) => (v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : i === 0 ? 0 : 10000))
        : [0, 10000];
    const parsedPage = Math.max(1, Math.floor(Number(page)) || 1);
    const parsedLimit = Math.max(1, Math.min(Number(limit) || 12, 100));

    const skip = (parsedPage - 1) * parsedLimit;

    const filters: Record<string, any> = {
      ...priceRangeFilter(parsedPriceRange[0], parsedPriceRange[1]),
      status: "Active",
      ...(await visibleProductShopFilter()),
    };
    // The filter UI sends slugs ("clothing"); products store the display name
    // ("Clothing & Fashion"). Without the mapping a category filter matched
    // nothing at all.
    const categoryValues = resolveCategoryValues(categories);
    if (categoryValues.length > 0) {
      filters.category = { in: categoryValues };
    }

    const searchTokens = tokenizeSearch(search);
    if (searchTokens.length > 0) {
      filters.AND = buildSearchClause(searchTokens);
    }

    const colorValues = listFromQuery(colors);
    if (colorValues.length > 0) {
      filters.colors = { hasSome: colorValues };
    }
    const sizeValues = listFromQuery(sizes);
    if (sizeValues.length > 0) {
      filters.sizes = { hasSome: sizeValues };
    }

    const stockFilter = stockFilterFromQuery(status);
    if (stockFilter) Object.assign(filters, stockFilter);

    // The page-level availability narrowing the address carries (`?inStock=false`). The search page
    // has read this since #2701; this endpoint ignored it, so the same link narrowed one page and
    // did nothing on the other. Only "true" narrows, which is `searchAdvanced`'s reading too: a
    // false value means out-of-stock items are included, and that is no constraint at all.
    //
    // The sidebar's own status checkboxes are the buyer's explicit answer about stock, so a status
    // that names one wins and `inStock` only fills the gap. Without that, a page whose address says
    // `inStock=true` could not reach its own "Out of Stock" option at all.
    if (!stockFilter && String(inStock) === "true") {
      filters.stock = { gt: 0 };
    }

    const [products, total] = await Promise.all([
      prisma.products.findMany({
        where: withProductNotDeleted(filters),
        skip,
        take: parsedLimit,
        orderBy: buildProductSortOrder(sort),
        include: {
          images: orderedImages,
          Shop: {
            include: {
              avatar: true,
            },
          },
        },
      }),
      prisma.products.count({ where: withProductNotDeleted(filters) }),
    ]);

    const totalPages = Math.ceil(total / parsedLimit);

    res.json({
      products,
      pagination: {
        total,
        page: parsedPage,
        totalPages,
        limit: parsedLimit,
      },
      appliedSort: buildProductSortOrder(sort),
    });
  } catch (error) {
    return next(error);
  }
};

//get filtered offers
export const getFilteredEvents = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      priceRange = [0, 10000],
      categories = [],
      colors = [],
      sizes = [],
      page = 1,
      limit = 12,
      status = [],
      sort,
      search,
    } = req.query;

    const parsedPriceRange =
      typeof priceRange === "string"
        ? priceRange.split(",").map((v, i) => (v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : i === 0 ? 0 : 10000))
        : [0, 10000];
    const parsedPage = Math.max(1, Math.floor(Number(page)) || 1);
    const parsedLimit = Math.max(1, Math.min(Number(limit) || 12, 100));

    const skip = (parsedPage - 1) * parsedLimit;

    const filters: Record<string, any> = {
      status: "Active",
      ...(await visibleProductShopFilter()),
      ...priceRangeFilter(parsedPriceRange[0], parsedPriceRange[1]),
      starting_date: {
        not: null,
        lte: new Date(),
      },
      ending_date: {
        gte: new Date(),
      },
    };
    const categoryValues = resolveCategoryValues(categories);
    if (categoryValues.length > 0) {
      filters.category = { in: categoryValues };
    }

    const searchTokens = tokenizeSearch(search);
    if (searchTokens.length > 0) {
      filters.AND = buildSearchClause(searchTokens);
    }

    const colorValues = listFromQuery(colors);
    if (colorValues.length > 0) {
      filters.colors = { hasSome: colorValues };
    }
    const sizeValues = listFromQuery(sizes);
    if (sizeValues.length > 0) {
      filters.sizes = { hasSome: sizeValues };
    }

    const stockFilter = stockFilterFromQuery(status);
    if (stockFilter) Object.assign(filters, stockFilter);

    const [products, total] = await Promise.all([
      prisma.products.findMany({
        where: withProductNotDeleted(filters),
        skip,
        take: parsedLimit,
        orderBy: buildProductSortOrder(sort),
        include: {
          images: orderedImages,
          Shop: {
            include: {
              avatar: true,
            },
          },
        },
      }),
      prisma.products.count({ where: withProductNotDeleted(filters) }),
    ]);

    const totalPages = Math.ceil(total / parsedLimit);

    res.json({
      products,
      pagination: {
        total,
        page: parsedPage,
        totalPages,
        limit: parsedLimit,
      },
      appliedSort: buildProductSortOrder(sort),
    });
  } catch (error) {
    return next(error);
  }
};

//get today's deals
export const getTodaysDeals = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      priceRange = [0, 10000],
      categories = [],
      colors = [],
      sizes = [],
      page = 1,
      limit = 12,
      sort = "newest",
      search = "",
      status = [],
    } = req.query;

    const parsedPriceRange =
      typeof priceRange === "string"
        ? priceRange.split(",").map((v, i) => (v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : i === 0 ? 0 : 10000))
        : [0, 10000];
    const parsedPage = Math.max(1, Math.floor(Number(page)) || 1);
    const parsedLimit = Math.max(1, Math.min(Number(limit) || 12, 100));

    const skip = (parsedPage - 1) * parsedLimit;

    const baseQuery: any = {
      status: "Active",
      ...(await visibleProductShopFilter()),
    };

    const dealCategoryValues = resolveCategoryValues(categories);
    if (dealCategoryValues.length > 0) {
      baseQuery.category = { in: dealCategoryValues };
    }

    const dealColorValues = listFromQuery(colors);
    if (dealColorValues.length > 0) {
      baseQuery.colors = { hasSome: dealColorValues };
    }

    const dealSizeValues = listFromQuery(sizes);
    if (dealSizeValues.length > 0) {
      baseQuery.sizes = { hasSome: dealSizeValues };
    }

    const dealsStockFilter = stockFilterFromQuery(status);
    if (dealsStockFilter) Object.assign(baseQuery, dealsStockFilter);

    // Every word of the search has to match somewhere, not the phrase as typed.
    const dealSearchTokens = tokenizeSearch(
      typeof search === "string" ? search.slice(0, 200) : "",
    );
    if (dealSearchTokens.length > 0) {
      baseQuery.AND = buildSearchClause(dealSearchTokens, { detailedDescription: true });
    }

    // Phase 1: only the few fields needed to decide what is on offer and to sort.
    // Comparing sale_price to regular_price cannot be done by the database, so
    // the filter runs here, but on small rows instead of full products.
    const allProducts = await prisma.products.findMany({
      where: withProductNotDeleted(baseQuery),
      select: {
        id: true,
        sale_price: true,
        regular_price: true,
        discount_codes: true,
        createdAt: true,
        ratings: true,
      },
    });

    const discountedProducts = allProducts
      .filter((product) => {
        if (product.discount_codes && product.discount_codes.length > 0)
          return true;

        if (product.regular_price && product.sale_price) {
          return product.sale_price < product.regular_price;
        }

        return false;
      })
      .filter((product) => {
        const price = product.sale_price || product.regular_price;
        return price >= parsedPriceRange[0] && price <= parsedPriceRange[1];
      });

    discountedProducts.sort((a, b) => {
      switch (sort) {
        case "price-low":
          return (
            (a.sale_price || a.regular_price) -
            (b.sale_price || b.regular_price)
          );
        case "price-high":
          return (
            (b.sale_price || b.regular_price) -
            (a.sale_price || a.regular_price)
          );
        case "newest":
          return (
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
          );
        case "average":
        default:
          return (b.ratings || 0) - (a.ratings || 0);
      }
    });

    const total = discountedProducts.length;
    const pageIds = discountedProducts
      .slice(skip, skip + parsedLimit)
      .map((product) => product.id);

    // Phase 2: full records (images, shop) for the requested page only, in page order.
    const pageProducts = pageIds.length
      ? await prisma.products.findMany({
          where: { id: { in: pageIds } },
          include: {
            images: orderedImages,
            Shop: {
              include: {
                avatar: true,
              },
            },
          },
        })
      : [];
    const byId = new Map(pageProducts.map((product) => [product.id, product]));
    const products = pageIds
      .map((id) => byId.get(id))
      .filter((product): product is NonNullable<typeof product> => !!product);

    const totalPages = Math.ceil(total / parsedLimit);

    res.json({
      products,
      pagination: {
        total,
        page: parsedPage,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

//get filtered Shops
export const getFilteredShops = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    let { category = [], country = [] } = req.query;
    const {
      page = 1,
      limit = 12,
      minRating,
      sortBy = "newest",
      notFollowed,
      userId,
    } = req.query;
    if (typeof category === "string") category = category.split(",");
    if (typeof country === "string") country = country.split(",");
    // qs can build nested objects out of crafted query keys; prisma only takes strings
    if (Array.isArray(category))
      category = category.filter((c) => typeof c === "string");
    if (Array.isArray(country))
      country = country.filter((c) => typeof c === "string");

    const parsedPage = Math.max(1, Math.floor(Number(page)) || 1);
    const parsedLimit = Math.max(1, Math.min(Number(limit) || 12, 100));
    const parsedMinRating = minRating ? Number(minRating) : 0;
    const skip = (parsedPage - 1) * parsedLimit;

    const filters: Record<string, any> = {};

    if (Array.isArray(category) && category.length > 0 && category[0] !== "") {
      filters.category = { hasSome: category };
    }
    if (Array.isArray(country) && country.length > 0 && country[0] !== "") {
      // country lives on the seller, shops have no such field
      filters.sellers = { is: { country: { in: country } } };
    }

    // soft-deleted shops stay out of the public listing
    filters.AND = publicShopAndClause();

    if (notFollowed === "true" && userId) {
      if (!/^[0-9a-fA-F]{24}$/.test(userId as string)) {
        return res
          .status(400)
          .json({ status: "error", message: "Invalid userId format" });
      }
      filters.followers = {
        none: {
          userId: userId as string,
        },
      };
    }

    // The shops page offers eight choices; six of them used to fall through to
    // the default, so "highest rated" quietly returned newest-first.
    let orderBy: any = {};
    switch (sortBy) {
      case "oldest":
        orderBy = { createdAt: "asc" };
        break;
      case "name":
      case "name_asc":
        orderBy = { name: "asc" };
        break;
      case "name_desc":
        orderBy = { name: "desc" };
        break;
      case "rating":
      case "rating_high":
        orderBy = { ratings: "desc" };
        break;
      case "rating_low":
        orderBy = { ratings: "asc" };
        break;
      case "followers":
      case "followers_high":
        orderBy = { followers: { _count: "desc" } };
        break;
      case "followers_low":
        orderBy = { followers: { _count: "asc" } };
        break;
      case "newest":
      default:
        orderBy = { createdAt: "desc" };
        break;
    }

    // The rating is an average over the shop's reviews, which MongoDB cannot
    // filter or sort through Prisma. With a minRating the database cannot
    // paginate either: filtering AFTER skip/take used to return empty pages
    // while matching shops sat past the cut. So a minRating fetch widens to
    // the full (capped) candidate set, filters, and slices; without one the
    // database paginates as before.
    const include = {
      sellers: { select: { id: true } },
      followers: true,
      reviews: {
        select: {
          rating: true,
        },
      },
      avatar: {
        select: {
          id: true,
          url: true,
        },
      },
      _count: {
        select: {
          products: true,
        },
      },
    } as const;

    const RATED_SHOPS_CAP = 1000;
    const filteringByRating = parsedMinRating > 0;

    // One annotated window: as two bare object literals the arms disagree on
    // take (the literal 1000 vs a number) and the spread is rejected.
    const pageWindow: { skip?: number; take: number } = filteringByRating
      ? { take: RATED_SHOPS_CAP }
      : { skip, take: parsedLimit };

    const [allShops, dbTotal] = await Promise.all([
      prisma.shops.findMany({
        where: filters,
        include,
        ...pageWindow,
        orderBy,
      }),
      filteringByRating ? Promise.resolve(0) : prisma.shops.count({ where: filters }),
    ]);

    const shopsWithRatings = allShops
      .map((shop) => {
        const shopReviews = (shop as any).reviews || [];
        const rating =
          shopReviews.length > 0
            ? shopReviews.reduce(
                (sum: number, review: any) => sum + review.rating,
                0,
              ) / shopReviews.length
            : 0;

        return {
          ...shop,
          rating: rating ? Math.round(rating * 10) / 10 : 0,
          avatar: (shop as any).avatar || null,
          reviews: shopReviews,
        };
      })
      .filter((shop) => {
        return (
          !filteringByRating ||
          (shop.rating && shop.rating >= parsedMinRating)
        );
      });

    const pageShops = filteringByRating
      ? shopsWithRatings.slice(skip, skip + parsedLimit)
      : shopsWithRatings;
    const total = filteringByRating ? shopsWithRatings.length : dbTotal;
    // The rated fetch is capped: past it there may be more shops the rating
    // filter never saw. Surface the cap instead of a quiet shortlist.
    const truncated = filteringByRating && allShops.length >= RATED_SHOPS_CAP;

    const totalPages = Math.ceil(total / parsedLimit);

    res.json({
      shops: pageShops,
      pagination: {
        total,
        page: parsedPage,
        totalPages,
        ...(truncated ? { truncated: true, truncatedTo: RATED_SHOPS_CAP } : {}),
      },
    });
  } catch (error) {
    return next(error);
  }
};

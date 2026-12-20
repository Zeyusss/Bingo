import { checkProductUpdate } from "../../utils/check-product-update";
import { resolveSalePrice, salePriceIsCleared } from "../../utils/sale-price";
import { visibleShopIds } from "../../utils/shop-visibility";
import { returnWindowDaysOf } from "@packages/utils/return-window";
import { AuthError, NotFoundError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { sanitizeRichHtml } from "@packages/libs/validation/sanitizeHtml";
import { sendZodValidationError } from "@packages/libs/validation/zodValidation";
import { NextFunction, Request, Response } from "express";
import {
  createProductSchema,
  returnWindowDaysField,
} from "../../schemas/product.schemas";
import { Prisma } from "@prisma/client";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { productStatusForFilter } from "@packages/utils/product-status";
import { orderedImages } from "@packages/libs/mongo/images-order";
import { pathParam } from "@packages/middleware/params";
import { standingProductReviews } from "@packages/libs/ratings/standing-reviews";
import { PUBLIC_REVIEW_WHERE } from "@packages/libs/reviews/moderation";

//create product
export const createProduct = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.seller?.shop?.id) {
      return res.status(400).json({
        message: "Seller shop is required to create a product",
      });
    }

    const parsed = createProductSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendZodValidationError(res, parsed.error);
    }

    const {
      title,
      short_description,
      detailed_description,
      warranty,
      custom_specifications,
      slug,
      tags,
      cash_on_delivery,
      brand,
      video_url,
      category,
      colors,
      sizes,
      discountCodes,
      stock,
      sale_price,
      regular_price,
      subCategory,
      customProperties,
      images,
      starting_date,
      ending_date,
      personalizationEnabled,
      returnWindowDays,
      personalizationInstructions,
      personalizationRequired,
    } = parsed.data;

    if (!req.seller.id) {
      return next(new AuthError("Only seller can create products"));
    }

    const slugChecking = await prisma.products.findUnique({
      where: {
        slug,
      },
    });
    if (slugChecking) {
      return next(
        new ValidationError("Slug already exist! Please use a different slug!"),
      );
    }

    // An image file belongs to the shop that uploaded it. Attaching a file id
    // another shop already owns would put their picture on this product and,
    // worse, leave both shops able to delete a file the other one is using.
    const shopId = req.seller?.shop?.id;
    const uploadedFileIds = (images ?? [])
      .map((img: any) => img.fileId)
      .filter(Boolean);
    if (uploadedFileIds.length > 0) {
      const existingRows = await prisma.images.findMany({
        where: { file_id: { in: uploadedFileIds } },
        select: {
          file_id: true,
          shopId: true,
          productsId: true,
          products: { select: { shopId: true } },
        },
      });
      // One row per file: a file already on a product (this shop's or not) is
      // not an upload that can be attached again.
      const foreign = existingRows.find((row) => {
        const owner = row.products?.shopId ?? row.shopId;
        return row.productsId != null || (owner != null && owner !== shopId);
      });
      if (foreign) {
        return next(new ValidationError("Invalid image."));
      }
    }

    let newProduct;
    try {
      newProduct = await prisma.products.create({
      data: {
        // Named rather than left to `@default(false)`: the column is an optional Boolean, so a
        // row created without it is invisible to every `{ isDeleted: false }` filter, and the
        // client refuses a create that omits it (packages/libs/prisma/is-deleted-writer-guard.ts).
        isDeleted: false,
        title,
        short_description,
        detailed_description: sanitizeRichHtml(detailed_description),
        warranty,
        cashOnDelivery:
          cash_on_delivery === undefined ? undefined : String(cash_on_delivery),
        slug,
        shopId: req.seller?.shop?.id,
        tags,
        brand,
        video_url: video_url || undefined,
        category,
        subCategory,
        colors,
        starting_date: starting_date ?? null,
        ending_date: ending_date ?? null,
        discount_codes: discountCodes,
        sizes,
        stock,
        // A product with no discount stores its regular price here, so
        // sale_price is always the price a buyer pays.
        sale_price:
          resolveSalePrice({ salePrice: sale_price, regularPrice: regular_price }) ??
          regular_price,
        regular_price,
        custom_properties: (customProperties ?? {}) as Prisma.InputJsonValue,
        custom_specifications: (custom_specifications ??
          {}) as Prisma.InputJsonValue,
        deletedAt: null,
        // Written only when the seller chose one: absent leaves the column's own
        // default, which is the number the case rules fall back to.
        ...(returnWindowDays !== undefined
          ? { returnWindowDays: Number(returnWindowDays) }
          : {}),
        personalizationEnabled: Boolean(personalizationEnabled),
        personalizationInstructions,
        personalizationRequired: Boolean(personalizationRequired),
      },
      });

      // Uploads were recorded when the files were sent; attach those rows to
      // the product. Rows that do not exist (older clients) are created.
      // The list arrives in the order the seller picked, so it is the position:
      // a row without one would sort before every numbered row and become the
      // product's main image.
      for (const [index, img] of images.entries()) {
        // Claim the upload for this shop, including a row written before
        // uploads were attributed, so the file always has an owner.
        const linked = await prisma.images.updateMany({
          where: { file_id: img.fileId, OR: [{ shopId }, { shopId: null }, { shopId: { isSet: false } }] },
          data: { productsId: newProduct.id, shopId, position: index },
        });
        if (linked.count === 0) {
          await prisma.images.create({
            data: {
              file_id: img.fileId,
              url: img.file_url,
              productsId: newProduct.id,
              shopId,
              position: index,
            },
          });
        }
      }
      newProduct = (await prisma.products.findUnique({
        where: { id: newProduct.id },
        include: { images: orderedImages },
      }))!;
    } catch (error: any) {
      // Two requests can pass the slug check together; the unique constraint
      // lets only one through, and the other lands here.
      if (error?.code === "P2002") {
        // The unique index on images.file_id can also be what trips here.
        if (String(error?.meta?.target ?? "").includes("file_id")) {
          return next(new ValidationError("Invalid image."));
        }
        return next(
          new ValidationError("Slug already exist! Please use a different slug!"),
        );
      }
      throw error;
    }
    // Send notifications to followers of this shop
    try {
      const followers = await prisma.followers.findMany({
        where: { shopId: req.seller?.shop?.id },
        include: {
          user: {
            select: { id: true, name: true },
          },
          shop: {
            select: { id: true, name: true },
          },
        },
      });

      // Create notifications for all followers
      const notificationPromises = followers.map((follower) =>
        prisma.notifications.create({
          data: {
            title: "New Product Added",
            message: `${follower.shop.name} just added a new product: ${title}`,
            creatorId: req.seller.id,
            receiverId: follower.user.id,
            redirect_link: `/product/${slug}`,
          },
        }),
      );

      await Promise.all(notificationPromises);

      console.log(
        `Sent ${followers.length} notifications for new product: ${title}`,
      );
    } catch (notificationError) {
      console.error("Error sending follower notifications:", notificationError);
      // Don't fail the product creation if notifications fail
    }

    res.status(200).json({
      success: true,
      newProduct,
    });
  } catch (error) {
    return next(error);
  }
};

// ---------------------------------------------------------------------------
// Shared product writes.
// The seller routes check ownership and then call these. The admin routes
// (controllers/product/admin-products.ts) call the same helpers directly, so no
// seller-only endpoint has to carry an admin exception.
// ---------------------------------------------------------------------------

export const removeProduct = async (
  productId: string,
  res: Response,
  next: NextFunction,
) => {
  try {
    const product = await prisma.products.findUnique({
      where: { id: productId },
      select: { id: true, isDeleted: true },
    });
    if (!product) {
      return next(new ValidationError("Product not found"));
    }
    if (product.isDeleted) {
      return next(new ValidationError("Product is already deleted"));
    }

    const deletedProduct = await prisma.products.update({
      where: { id: productId },
      data: {
        isDeleted: true,
        deletedAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

    return res.status(200).json({
      message:
        "Product is scheduled for deletion in 24 hours. You can restore it within this period before it is permanently deleted.",
      deletedAt: deletedProduct.deletedAt,
    });
  } catch (error) {
    return next(error);
  }
};

export const restoreRemovedProduct = async (
  productId: string,
  res: Response,
  next: NextFunction,
) => {
  try {
    const product = await prisma.products.findUnique({
      where: { id: productId },
      select: { id: true, isDeleted: true },
    });
    if (!product) {
      return next(new ValidationError("Product not found"));
    }
    if (!product.isDeleted) {
      return res.status(400).json({ message: "Product is not in deleted state" });
    }

    await prisma.products.update({
      where: { id: productId },
      data: { isDeleted: false, deletedAt: null },
    });

    return res.status(200).json({ message: "Product successfully restored!" });
  } catch (error) {
    return next(error);
  }
};

export const applyProductUpdate = async (
  productId: string,
  body: any,
  existingProduct: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      title,
      detailed_description,
      regular_price,
      sale_price,
      category,
      subCategory,
      stock,
      tags,
      starting_date,
      ending_date,
      returnWindowDays,
    } = body;

    if (
      regular_price !== undefined &&
      (isNaN(parseFloat(regular_price)) || parseFloat(regular_price) <= 0)
    ) {
      return next(new ValidationError("regular_price must be a number greater than 0"));
    }
    // Row 928: an emptied field is the seller asking to end the sale, not a bad
    // number. Only a value that is neither empty nor a usable price is refused,
    // and the message says which of the two the field takes - the old one named a
    // rule the seller had not broken and left them no way to clear the price.
    if (
      sale_price !== undefined &&
      !salePriceIsCleared(sale_price) &&
      (isNaN(parseFloat(sale_price)) || parseFloat(sale_price) <= 0)
    ) {
      return next(
        new ValidationError(
          "Sale price must be above 0, or leave it empty to end the sale",
        ),
      );
    }
    if (stock !== undefined && (isNaN(parseInt(stock)) || parseInt(stock) < 0)) {
      return next(new ValidationError("stock cannot be negative"));
    }
    if (
      sale_price !== undefined &&
      !salePriceIsCleared(sale_price) &&
      regular_price !== undefined &&
      parseFloat(sale_price) > parseFloat(regular_price)
    ) {
      return next(new ValidationError("sale_price cannot exceed regular_price"));
    }
    if (starting_date && isNaN(new Date(starting_date).getTime())) {
      return next(new ValidationError("starting_date is not a valid date"));
    }
    if (ending_date && isNaN(new Date(ending_date).getTime())) {
      return next(new ValidationError("ending_date is not a valid date"));
    }

    const updateError = checkProductUpdate(body, existingProduct);
    if (updateError) {
      return next(new ValidationError(updateError));
    }

    // Stock is applied as a delta, never an absolute write. A buyer's
    // reservation or completion can land between the seller opening the form
    // and saving it; an absolute write of the stale form value would
    // resurrect units that are already reserved or sold. The delta composes
    // with those atomic moves instead, and the guarded update refuses to
    // drive available stock below zero (someone reserved units in between).
    const stockDelta =
      stock !== undefined ? parseInt(stock) - existingProduct.stock : 0;

    const updateData: any = {
      title: title || existingProduct.title,
      detailed_description: detailed_description
        ? sanitizeRichHtml(detailed_description)
        : existingProduct.detailed_description,
      regular_price: regular_price
        ? parseFloat(regular_price)
        : existingProduct.regular_price,
      // Never write a null back: if this request does not set a sale price and
      // none is stored, the price to pay is the regular price.
      sale_price: resolveSalePrice({
        salePrice: sale_price,
        regularPrice: regular_price ? parseFloat(regular_price) : existingProduct.regular_price,
        existingSalePrice: existingProduct.sale_price,
      }),
      category: category || existingProduct.category,
      subCategory: subCategory || existingProduct.subCategory,
      tags: tags
        ? Array.isArray(tags)
          ? tags
          : tags.split(",").map((tag: string) => tag.trim())
        : existingProduct.tags,
      starting_date:
        starting_date !== undefined
          ? starting_date
            ? new Date(starting_date)
            : null
          : existingProduct.starting_date,
      ending_date:
        ending_date !== undefined
          ? ending_date
            ? new Date(ending_date)
            : null
          : existingProduct.ending_date,
      updatedAt: new Date(),
    };
    // The seller's own return window. Validated here as well as in the create
    // schema because this path is checked inline: a number that is not a whole
    // day between 1 and 365 would decide a buyer's case deadline, and a string
    // written into an Int column is a runtime error rather than a refusal.
    if (
      Object.prototype.hasOwnProperty.call(body, "returnWindowDays") &&
      returnWindowDays !== undefined
    ) {
      // An edit that sends null or "" is asking to clear the field, and this
      // route cannot do that: the column's default is the platform's number, and
      // a cleared window would fall back to it silently. Refused rather than
      // answered with a 200 that changed nothing.
      if (returnWindowDays === null || returnWindowDays === "") {
        return next(
          new ValidationError(
            "A return window cannot be cleared. Send a whole number of days between 1 and 30, or leave the field out to keep the current one.",
          ),
        );
      }
      const parsedWindow = returnWindowDaysField.safeParse(returnWindowDays);
      if (!parsedWindow.success) {
        return next(
          new ValidationError("returnWindowDays must be a whole number of days between 1 and 30"),
        );
      }
      // The field's own preprocess trims a string and maps "" to undefined, so a
      // whitespace-only value arrives here defined and parses to undefined, which
      // z.number().optional() accepts. Left alone, the update is issued with the key
      // present and undefined, Prisma drops it, and the seller is answered 200 while
      // the window does not move - the silent no-op the empty string above is
      // refused for, one space away from it.
      if (parsedWindow.data === undefined) {
        return next(
          new ValidationError(
            "A return window cannot be cleared. Send a whole number of days between 1 and 30, or leave the field out to keep the current one.",
          ),
        );
      }
      updateData.returnWindowDays = parsedWindow.data;
    }
    if (stock !== undefined) {
      updateData.stock = { increment: stockDelta };
    }

    const applied = await prisma.products.updateMany({
      where: {
        id: productId,
        ...(stockDelta < 0 ? { stock: { gte: -stockDelta } } : {}),
      },
      data: updateData,
    });
    if (applied.count === 0) {
      return res.status(409).json({
        message:
          "Stock changed while you were editing (units were reserved or sold). Refresh the page and try again.",
      });
    }

    const updatedProduct = await prisma.products.findUnique({
      where: { id: productId },
    });

    return res.status(200).json({
      success: true,
      message: "Product updated successfully",
      product: updatedProduct,
    });
  } catch (error) {
    return next(error);
  }
};

// delete product
export const deleteProduct = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const productId = pathParam(req, "productId");
    if (!/^[0-9a-fA-F]{24}$/.test(productId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid productId format" });
    }
    const sellerId = req.seller?.shop?.id;

    const product = await prisma.products.findUnique({
      where: { id: productId },
      select: { id: true, shopId: true },
    });
    if (!product) {
      return next(new ValidationError("Product not found"));
    }
    if (product.shopId !== sellerId) {
      return res.status(403).json({ message: "Forbidden" });
    }

    return removeProduct(productId, res, next);
  } catch (error) {
    return next(error);
  }
};

// update product
export const updateProduct = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const productId = pathParam(req, "productId");
    if (!/^[0-9a-fA-F]{24}$/.test(productId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid productId format" });
    }

    const whereCondition = {
      id: productId,
      Shop: {
        sellerId: req.seller?.id,
      },
    };

    const existingProduct = await prisma.products.findFirst({
      where: whereCondition,
    });

    if (!existingProduct) {
      const productExists = await prisma.products.findUnique({
        where: { id: productId },
        select: { id: true },
      });
      if (productExists) {
        return res.status(403).json({ message: "Forbidden" });
      }
      return next(
        new NotFoundError(
          "Product not found or you don't have permission to update it",
        ),
      );
    }

    return applyProductUpdate(productId, req.body, existingProduct, res, next);
  } catch (error) {
    return next(error);
  }
};

//restore product
export const restoreProduct = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const productId = pathParam(req, "productId");
    if (!/^[0-9a-fA-F]{24}$/.test(productId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid productId format" });
    }
    const sellerId = req.seller?.shop?.id;

    const product = await prisma.products.findUnique({
      where: { id: productId },
      select: { id: true, shopId: true },
    });
    if (!product) {
      return next(new ValidationError("Product not found"));
    }
    if (product.shopId !== sellerId) {
      return res.status(403).json({ message: "Forbidden" });
    }

    return restoreRemovedProduct(productId, res, next);
  } catch (error) {
    return next(error);
  }
};

export const getProductDetails = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const slug = pathParam(req, "slug");
    if (!slug) {
      return res.status(400).json({ message: "Product slug is required" });
    }
    // A direct link to a product whose shop is hidden must 404 like the shop
    // page does, or the product stays reachable and buyable from a URL.
    const product = await prisma.products.findFirst({
      where: withProductNotDeleted({
        slug,
        status: "Active",
        shopId: { in: await visibleShopIds() },
      }),
      include: {
        images: orderedImages,
        Shop: {
          include: {
            avatar: true,
          },
        },
      },
    });
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }
    // The "(N customer reviews)" beside the stars. It is counted over the same
    // set the stored average is computed over (standingProductReviews, which
    // recalculateProductRating uses), so the number a buyer reads describes the
    // average next to it. It used to be the length of the first page of public
    // reviews, which is neither that set nor the whole of it.
    const [standingReviews, publicReviews] = await Promise.all([
      standingProductReviews(prisma, product.id),
      // Every public review, which is what the list under the stars shows.
      prisma.productReviews.count({ where: { productsId: product.id, ...PUBLIC_REVIEW_WHERE } }),
    ]);
    const ratingsCount = standingReviews.length;
    return res.status(200).json({
      product: {
        ...product,
        ratingsCount,
        reviewsCount: publicReviews,
        // The window the buyer's page shows, resolved on the server: the
        // product's own number when the seller chose one, otherwise the default
        // defined once in packages/utils/return-window. The page renders this
        // field and writes no number of its own.
        effectiveReturnWindowDays: returnWindowDaysOf(product),
        detailed_description: sanitizeRichHtml(product.detailed_description),
      },
    });
  } catch (error) {
    return next(error);
  }
};

// get logged in seller products
export const getShopProducts = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      page = 1,
      limit = 10,
      search = "",
      sortBy = "createdAt",
      sortOrder = "desc",
      status = "all",
      category = "all",
      stockStatus = "all",
    } = req.query;

    const pageNum = Math.max(1, parseInt(page as string) || 1);
    const limitNum = Math.max(1, Math.min(parseInt(limit as string) || 10, 100));
    const skip = (pageNum - 1) * limitNum;

    const whereClause: any = {
      shopId: req?.seller?.shop?.id,
    };

    if (search) {
      const searchRx = escapeRegex(String(Array.isArray(search) ? search[0] : search));
      const searchConditions: any[] = [
        { title: { contains: searchRx, mode: "insensitive" } },
        { short_description: { contains: searchRx, mode: "insensitive" } },
        { detailed_description: { contains: searchRx, mode: "insensitive" } },
        { category: { contains: searchRx, mode: "insensitive" } },
        // A repeated query parameter makes `search` an array, and `has` takes one
        // element: Prisma throws on an array and the whole seller list answers
        // 500. The other arms coerce to a scalar before using it; this one did
        // not. `has` is an exact element match, so it takes the value as typed,
        // not the escaped pattern the text arms use.
        { tags: { has: String(Array.isArray(search) ? search[0] : search) } },
        { brand: { contains: searchRx, mode: "insensitive" } },
      ];

      whereClause.OR = searchConditions;
    }

    // The filter values the seller's list offers are the ones this knows - both
    // sides read @packages/utils/product-status, so an option that filters nothing
    // cannot be offered (row 421). The capitalised forms are still accepted: they
    // are what an older client or a hand-built URL sends.
    const selectedStatus = productStatusForFilter(status);

    if (selectedStatus) {
      whereClause.status = selectedStatus;
    }

    if (category !== "all") {
      // The category is stored data, not only typed input: the seller's dropdown
      // is built from the shop's own category list, so "Home (Decor)" and
      // "Sale (50%)" are real options. Unescaped, that value was a pattern -
      // "(" or "[" is an invalid one, which threw at the count and answered 500,
      // "Home (Decor)" matched nothing because the parentheses were a group, and
      // "." or ".*" matched every product. Same helper as the search above; the
      // pattern stays unanchored either way, so the index plan is unchanged and
      // what changes is what the scan matches.
      const categoryRx = escapeRegex(String(Array.isArray(category) ? category[0] : category));
      whereClause.category = { contains: categoryRx, mode: "insensitive" };
    }

    // The header's In Stock / Out of Stock counts run over everything the list is
    // filtered by except stock itself (row 419), so with the stock filter off they
    // add up to the list's own total. Captured before the stock arm is added.
    const headerWhere: any = { ...whereClause };

    if (stockStatus === "inStock") {
      whereClause.stock = { gt: 0 };
    } else if (stockStatus === "outOfStock") {
      whereClause.stock = { lte: 0 };
    }

    const sortFieldMapping: { [key: string]: string } = {
      name: "title",
      title: "title",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
      price: "regular_price",
      stock: "stock",
      category: "category",
      status: "status",
      ratings: "ratings",
    };

    const actualSortField = sortFieldMapping[sortBy as string] || "createdAt";
    const orderBy: any = {};
    orderBy[actualSortField] = sortOrder === "asc" ? "asc" : "desc";

    const totalProducts = await prisma.products.count({
      where: withProductNotDeleted(whereClause),
    });

    const products = await prisma.products.findMany({
      where: withProductNotDeleted(whereClause),
      include: {
        images: orderedImages,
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
      },
      orderBy,
      skip,
      take: limitNum,
    });

    // Same where as the list - search, status, category, soft deletion - with
    // only the stock arm swapped. It used to count the whole shop, deleted
    // products included, so the header could exceed the "{N} products" beside it.
    const [inStockCount, outOfStockCount] = await Promise.all([
      prisma.products.count({
        where: withProductNotDeleted({ ...headerWhere, stock: { gt: 0 } }),
      }),
      prisma.products.count({
        where: withProductNotDeleted({ ...headerWhere, stock: { lte: 0 } }),
      }),
    ]);

    const totalPages = Math.ceil(totalProducts / limitNum);
    const hasNext = pageNum < totalPages;
    const hasPrev = pageNum > 1;

    const pagination = {
      total: totalProducts,
      page: pageNum,
      limit: limitNum,
      totalPages,
      hasNext,
      hasPrev,
    };

    const summary = {
      totalProducts,
      inStockCount,
      outOfStockCount,
    };

    res.status(200).json({
      success: true,
      products,
      pagination,
      summary,
    });
  } catch (error) {
    return next(error);
  }
};

// get seller's product categories for filter dropdown
export const getSellerProductCategories = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = req?.seller?.shop?.id;

    if (!sellerId) {
      return next(new AuthError("Seller not authenticated"));
    }

    const categories = await prisma.products.findMany({
      where: withProductNotDeleted({
        shopId: sellerId,
      }),
      select: {
        category: true,
      },
      distinct: ["category"],
    });

    const uniqueCategories = categories
      .map((p) => p.category)
      .filter((category) => category && category.trim() !== "")
      .sort();

    res.status(200).json({
      success: true,
      categories: uniqueCategories,
    });
  } catch (error) {
    return next(error);
  }
};

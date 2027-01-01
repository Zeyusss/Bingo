import type { Prisma } from "@prisma/client";
import { checkShopFields } from "@packages/libs/validation/shop-fields";
import { formatDay } from "@packages/utils/date";
import { NextFunction, Request, Response } from "express";
import { NotFoundError, AuthError, ForbiddenError, ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { isValidSlug } from "@packages/utils/slug";
import { maskDeletedAuthors } from "@packages/utils/mask-deleted-author";
import { DEFAULT_PROFILE_IMAGE, DEFAULT_COVER_IMAGE } from "./shared";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import { verifiedSellerWhere } from "../../utils/shop-filters";
import { PUBLIC_REVIEW_WHERE } from "@packages/libs/reviews/moderation";
import { pathParam } from "@packages/middleware/params";
import { storefrontTrustForShop } from "@packages/libs/seller-trust";
import { createLogger } from "@packages/libs/logs/structured-logger";

const logger = createLogger("seller-service");

// An order the shop still has to deliver: paid, or cash on delivery that is still
// pending, and not yet delivered or cancelled. Unpaid checkout sessions do not count.
export const findOpenShopOrder = (shopId: string) =>
  prisma.orders.findFirst({
    where: {
      shopId,
      status: { in: ["Paid", "Pending"] },
      OR: [
        { deliveryStatus: null },
        { deliveryStatus: { isSet: false } },
        { deliveryStatus: { notIn: ["Delivered", "Cancelled"] } },
      ],
    },
    select: { id: true },
  });

export const deleteShop = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;
    const { deletionDate } = req.body;

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      include: { shop: true },
    });
    if (!seller || !seller.shop) {
      return next(new NotFoundError("Seller or Shop not found"));
    }


    // Open orders must be delivered or cancelled first, so no buyer is left waiting.
    const openOrder = await findOpenShopOrder(seller.shop.id);
    if (openOrder) {
      return next(
        new ValidationError(
          "This shop still has open orders. Deliver or cancel them before deleting the shop."
        )
      );
    }

    let deletedAt: Date;
    if (deletionDate) {
      deletedAt = new Date(deletionDate);
      if (isNaN(deletedAt.getTime())) {
        return next(new ValidationError("Deletion date is not a valid date"));
      }
      const now = new Date();
      if (deletedAt <= now) {
        return next(new ValidationError("Deletion date must be in the future"));
      }
      // The grace period is 28 days; a later date would keep the shop in limbo longer.
      const latest = new Date(now);
      latest.setDate(latest.getDate() + 28);
      if (deletedAt > latest) {
        return next(new ValidationError("Deletion date must be within 28 days"));
      }
    } else {
      deletedAt = new Date();
      deletedAt.setDate(deletedAt.getDate() + 28);
    }

    await prisma.$transaction([
      prisma.sellers.update({
        where: { id: sellerId },
        data: {
          deletedAt,
        },
      }),
      prisma.shops.update({
        where: { id: seller.shop.id },
        data: {
          // both flags: storefront listings filter on isDeleted, the restore
          // window reads deletedAt
          isDeleted: true,
          deletedAt,
        },
      }),
      prisma.products.updateMany({
        where: withProductNotDeleted({ shopId: seller.shop.id, }),
        // deletedAt as well as isDeleted: the product cleanup cron only
        // hard-deletes products whose deletedAt has passed, so a soft delete
        // without it leaves the product stuck forever.
        data: { isDeleted: true, deletedAt },
      }),
    ]);

    const deletionDateString = formatDay(deletedAt);
    return res.status(200).json({
      message: `Shop and seller are scheduled for deletion on ${deletionDateString}. Nothing is erased: you can restore them until that date.`,
      deletionDate: deletedAt.toISOString(),
    });
  } catch (error) {
    return next(error);
  }
};

//restore shop
export const restoreShop = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      include: { shop: true },
    });
    if (!seller || !seller.shop) {
      return next(new NotFoundError("Seller or Shop not found"));
    }
    if (!seller.deletedAt) {
      return next(
        new ForbiddenError(
          "Shop is not scheduled for deletion. Nothing to restore."
        )
      );
    }

    const now = new Date();
    const deletedAt = new Date(seller.deletedAt);
    if (now > deletedAt) {
      return next(
        new ForbiddenError(
          "Cannot restore. The 28-day recovery period has expired."
        )
      );
    }

    const [, , restoredProducts, stillHidden] = await prisma.$transaction([
      prisma.sellers.update({
        where: { id: sellerId },
        data: {
          isDeleted: false, 
          deletedAt: null,  
        },
      }),
      prisma.shops.update({
        where: { id: seller.shop.id },
        data: {
          isDeleted: false, 
          deletedAt: null, 
        },
      }),
      // Only bring back the products the shop deletion itself took down.
      // That deletion stamps every product it hides with the shop's own
      // deletedAt, so the date is what identifies them; products the seller
      // deleted on their own carry a different date and stay deleted. A shop
      // retired before the stamp existed has products with no date at all,
      // which also belong to the shop deletion.
      prisma.products.updateMany({
        where: {
          shopId: seller.shop.id,
          isDeleted: true,
          OR: [{ deletedAt }, { deletedAt: null }, { deletedAt: { isSet: false } }],
        },
        // The date has to go too: the product cleanup cron hard-deletes
        // anything still carrying a past date, restored or not.
        data: { isDeleted: false, deletedAt: null },
      }),
      // Counted inside the transaction, after the restore: what is still hidden
      // is the difference between a shop that had nothing to bring back and a
      // restore that matched nothing it should have. This handler reported
      // success for both.
      prisma.products.count({ where: { shopId: seller.shop.id, isDeleted: true } }),
    ]);
    const broughtBack = Number(restoredProducts?.count ?? 0);
    const hidden = Number(stillHidden ?? 0);
    if (broughtBack === 0 && hidden > 0) {
      logger.error(
        `Restore of shop ${seller.shop.id} matched no products while ${hidden} are still hidden`,
      );
      return res.status(200).json({
        message: `Shop and seller restored, but no products matched the restore and ${hidden} are still hidden.`,
      });
    }
    return res.status(200).json({
      message:
        broughtBack === 0
          ? "Shop and seller restored; no products were hidden."
          : `Shop and seller restored, and ${broughtBack} product${broughtBack === 1 ? "" : "s"} brought back.`,
    });
  } catch (error) {
    return next(error);
  }
};

// change the storefront slug
export const updateShopSlug = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const slug = typeof req.body?.slug === "string" ? req.body.slug.trim().toLowerCase() : "";
    if (!req.seller?.id) {
      return next(new AuthError("Only sellers can change their store link."));
    }
    if (!isValidSlug(slug)) {
      return next(
        new ValidationError(
          "Store link must be 3-40 characters: lowercase letters, numbers and single dashes."
        )
      );
    }

    const shop = await prisma.shops.findUnique({
      where: { sellerId: req.seller.id },
      select: { id: true, slug: true },
    });
    if (!shop) {
      return next(new NotFoundError("Shop not found for this seller."));
    }

    const taken = await prisma.shops.findFirst({
      where: { slug, NOT: { id: shop.id } },
      select: { id: true },
    });
    if (taken) {
      return next(new ValidationError("That store link is already taken."));
    }

    await prisma.shops.update({ where: { id: shop.id }, data: { slug } });
    return res.status(200).json({ success: true, slug });
  } catch (error) {
    return next(error);
  }
};

// get seller (publick preview)
export const getSellerInfo = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    // The param is either a shop id or a storefront slug.
    const idOrSlug = pathParam(req, "id");
    const isObjectId = /^[0-9a-fA-F]{24}$/.test(idOrSlug);
    if (!isObjectId && !isValidSlug(idOrSlug)) {
      return res.status(400).json({ status: "error", message: "Invalid shop id or slug" });
    }

    // Soft-deleted shops are hidden from the public storefront while they sit
    // in the restore grace period. shops.isDeleted is optional, so the shared
    // two-arm clause is the right one - `{ not: true }` alone skips every shop
    // written before the field existed - and it goes through the helper so it
    // lands in the AND list rather than as a top-level OR this where could
    // later collide with.
    // A shop is public once its seller is verified. Until then the storefront
    // is not listed and not reachable: a buyer should not land on a seller
    // nobody has checked, and an empty listed shop is worse than no shop.
    const verifiedSeller = verifiedSellerWhere();
    // Typed against the generated Prisma select, so a field the model does not
    // have fails the typecheck instead of failing the query at runtime.
    const shopSelect = {
      id: true,
      name: true,
      slug: true,
      bio: true,
      category: true,
      address: true,
      opening_hours: true,
      website: true,
      socialLinks: true,
      ratings: true,
      coverBanner: true,
      createdAt: true,
      // Dead code on the client today (a sellers.id is never a users.id), but it
      // is the field that comparison reads, so it stays until that comparison is
      // replaced by a real ownership signal.
      sellerId: true,
      avatar: { select: { id: true, url: true } },
      reviews: {
        // A shop's public page shows only the reviews an admin has not hidden.
        // Without this filter a hidden review came back with its text, its
        // hiddenReason and the reviewer's id on a route anyone can call.
        where: PUBLIC_REVIEW_WHERE,
        // An explicit shape rather than a spread: the review row carries the
        // moderation fields and the reviewer's id, and neither belongs in a
        // public read.
        select: {
          id: true,
          rating: true,
          reviews: true,
          createdAt: true,
          user: {
            select: {
              name: true,
              avatar: { select: { url: true } },
              isDeleted: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 5,
      },
    } satisfies Prisma.shopsSelect;

    const shop = await prisma.shops.findFirst({
      where: withProductNotDeleted({
        AND: [
          isObjectId ? { id: idOrSlug } : { slug: idOrSlug },
          verifiedSeller,
        ],
      }),
      select: shopSelect,
    });

    if (!shop) {
      return res
        .status(404)
        .json({ status: "error", message: "Shop not found" });
    }

    const followersCount = await prisma.followers.count({
      where: { shopId: shop.id },
    });

    const productsCount = await prisma.products.count({
      where: withProductNotDeleted({
        shopId: shop.id,
        status: "Active",
        OR: [{ starting_date: null }, { starting_date: { isSet: false } }],
      }),
    });

    const eventsCount = await prisma.products.count({
      where: withProductNotDeleted({
        shopId: shop.id,
        status: "Active",
        starting_date: {
          not: null,
        },
      }),
    });

    const shopWithDefaults = {
      ...shop,
      avatar: shop.avatar?.url || DEFAULT_PROFILE_IMAGE,
      coverBanner: shop.coverBanner || DEFAULT_COVER_IMAGE,
      // A deleted account is not named on a shop's page either (row 1319). The mask
      // runs after the avatar default is resolved, so a masked reviewer keeps no
      // picture rather than the page's placeholder standing in for one.
      reviews: maskDeletedAuthors(
        shop.reviews?.map((review: any) => ({
          ...review,
          user: {
            ...review.user,
            avatar: review.user?.avatar?.url || DEFAULT_PROFILE_IMAGE,
          },
        })) || []
      ),
    };

    // What the storefront may say about this shop's record, decided by the same reader the ledger
    // pays on. The floor, the window and the basis points are all in the payload so the line has
    // nothing to recompute: a page that derived its own rate would print a number the money does not
    // follow, and one that decided its own floor would publish a percentage over two orders.
    const trust = await storefrontTrustForShop(shop.id);

    res.status(200).json({
      success: true,
      shop: shopWithDefaults,
      followersCount,
      productsCount,
      eventsCount,
      trust,
    });
  } catch (error) {
    return next(error);
  }
};

// edit seller profile
export const editSellerProfile = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { name, bio, address, opening_hours } = req.body;

    if (!name || !bio || !address || !opening_hours) {
      return next(new ValidationError("Please fill all the fields"));
    }
    const shopFieldError = checkShopFields(req.body);
    if (shopFieldError) return next(new ValidationError(shopFieldError));
    if (!req.seller?.id) {
      return next(new AuthError("Only sellers can edit thier profile."));
    }

    const existingShop = await prisma.shops.findUnique({
      where: { sellerId: req.seller.id },
    });

    if (!existingShop) {
      return next(new ValidationError("Shop not found for this seller."));
    }

    const updatedShop = await prisma.shops.update({
      where: { sellerId: req.seller.id },
      data: {
        name,
        bio,
        address,
        opening_hours,
      },
      include: {
        avatar: {
          select: {
            id: true,
            url: true,
          },
        },
      },
    });

    res.status(200).json({
      success: true,
      message: "Shop profile updated successfully!",
      shop: {
        ...updatedShop,
        avatar: updatedShop.avatar?.url || DEFAULT_PROFILE_IMAGE,
        coverBanner: updatedShop.coverBanner || DEFAULT_COVER_IMAGE,
      },
    });
  } catch (error) {
    return next(error);
  }
};

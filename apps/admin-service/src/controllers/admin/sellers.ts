import { checkNameEmail } from "../../utils/name-email";
import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { collisionIds, findByAddress, normaliseEmail } from "@packages/utils/email";
import { retireSeller } from "./seller-retirement";
import { ConflictError, ValidationError } from "@packages/error-handler";
import { auditAdminAction } from "../../utils/admin-audit";
import { pathParam } from "@packages/middleware/params";
import { notDeletedRequired } from "@packages/libs/mongo/unset";
import {
  pickFields,
  sellerDetailSelect,
  sellerView,
  userView,
} from "@packages/libs/user-view";
import { countsAsSale, netRevenueOf } from "@packages/utils/order-status";
import { createLogger } from "@packages/libs/logs/structured-logger";

const logger = createLogger("admin-service");

// get all sellers
export const getAllSellers = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(
      100,
      Math.max(1, parseInt(req.query.limit as string) || 20),
    );
    const skip = (page - 1) * limit;
    const showDeleted = req.query.showDeleted === "true";
    // `isDeleted: false` is an equality, so a seller row written before the
    // column existed matched neither branch and was invisible in both lists.
    // The live branch is the shared not-deleted predicate, and it is not a fix
    // for those rows: measured, `{ isDeleted: { not: true } }` returns only
    // rows carrying false, so it reaches rows written with the column and cannot
    // reach a row written before it existed. The backfill is what fixes them
    // (row 276 open, row 247 partial). The deleted branch stays an equality on
    // true.
    const where = showDeleted ? { isDeleted: true } : { ...notDeletedRequired };

    const [sellers, totalSellers] = await Promise.all([
      prisma.sellers.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          email: true,
          createdAt: true,
          isDeleted: true,
          isBlocked: true,
          blockedAt: true,
          deletedAt: true,
          shop: {
            select: {
              name: true,
              avatar: true,
              address: true,
            },
          },
        },
      }),
      prisma.sellers.count({ where }),
    ]);

    const totalPages = Math.ceil(totalSellers / limit);
    res.status(200).json({
      success: true,
      data: sellers,
      meta: {
        totalSellers,
        currentPage: page,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// Block/Unblock seller
export const blockSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");
    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return next(new ValidationError("Invalid seller ID format"));
    }
    const seller = await prisma.sellers.findUnique({ where: { id: sellerId } });
    if (!seller) {
      return next(new ValidationError("Seller not found"));
    }
    // The write is conditional on the state this handler read (row 360). The
    // block flag and the verification pair are derived from `seller`, so a
    // verification review or another admin landing between the read and this
    // write would otherwise be overwritten by a decision taken on the old row:
    // approve a blocked seller in that window and the block would write
    // isVerified false with verificationStatus Approved, a pair the rest of the
    // app reads as "verified but no badge". Matching the two fields we derive
    // from turns that into a miss, and a miss is refused below rather than
    // written. A transaction was the other option and it would have worked: a
    // read-then-write inside one takes a snapshot, and a concurrent commit to the
    // same document aborts it with a write conflict. The conditional write is the
    // better tool here - one filter instead of a retry loop, a failure the admin
    // can act on, and nothing paid when nothing raced - not a workaround for a
    // transaction that could not do the job.
    //
    // The guard cannot be weakened by an undefined value: Prisma drops an
    // undefined key from a `where`, and both fields are required with defaults in
    // the schema, so no row can be missing either one.
    let updatedSeller: any;
    try {
      updatedSeller = await prisma.sellers.update({
        // The row the table prints, not the row minus its password: a column
        // added to `sellers` later must not arrive here by default, and the
        // verification documents on that model never do.
        select: sellerView("adminMutation"),
        where: {
          id: sellerId,
          isBlocked: seller.isBlocked,
          verificationStatus: seller.verificationStatus,
        },
        data: {
          isBlocked: !seller.isBlocked,
          blockedAt: !seller.isBlocked ? new Date() : null,
          // A blocked seller must not keep showing a verified badge: the badge
          // is the promise we made to buyers. Unblocking does not hand it back -
          // an admin approves them again through the verification review.
          //
          // isVerified and verificationStatus are two words for one fact, so they
          // move together here: an Approved seller goes back to Pending, the state
          // that says "waiting for an admin to approve again". Left at Approved,
          // the verification stats and the status filter counted a seller who
          // cannot sell, and after an unblock the seller's own page showed
          // "Approved" with no badge. Any other status is left as it is: a
          // Rejected or Pending seller was never verified, so there is nothing
          // to move. Row 319.
          ...(seller.isBlocked
            ? {}
            : {
                isVerified: false,
                ...(seller.verificationStatus === "Approved"
                  ? { verificationStatus: "Pending" as const }
                  : {}),
              }),
        },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        // The row moved under us, or was removed. Refusing is the honest
        // answer: the admin is looking at a seller that is no longer in the
        // state their click was made against.
        return next(
          new ConflictError(
            "This seller changed while the request was in flight. Reload and try again.",
          ),
        );
      }
      throw error;
    }
    await auditAdminAction(
      req,
      updatedSeller.isBlocked ? "seller.block" : "seller.unblock",
      { type: "seller", id: sellerId, label: updatedSeller.email },
    );

    res.status(200).json({
      success: true,
      message: `Seller ${updatedSeller.isBlocked ? "blocked" : "unblocked"} successfully`,
      seller: pickFields(updatedSeller, sellerView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Delete seller
export const deleteSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    const seller = await retireSeller(sellerId, { purgeProducts: true });
    if (!seller) {
      return res
        .status(404)
        .json({ success: false, message: "Seller not found" });
    }
    await auditAdminAction(req, "seller.delete", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    });

    res.status(200).json({
      success: true,
      message: "Seller, shop, and products soft deleted",
    });
  } catch (error) {
    return next(error);
  }
};

// Update seller
export const updateSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");
    const { name, email } = req.body;

    const fieldError = checkNameEmail(req.body);
    if (fieldError) {
      return res.status(400).json({ status: "error", message: fieldError });
    }

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    let seller: any;
    try {
      seller = await prisma.sellers.update({
        select: sellerView("adminMutation"),
        where: { id: sellerId },
        data: { name, email },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "Seller not found" });
      }
      if (error?.code === "P2002") {
        return res
          .status(400)
          .json({ success: false, message: "Email is already in use" });
      }
      throw error;
    }
    await auditAdminAction(req, "seller.update", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    });

    res.status(200).json({
      success: true,
      message: "Seller updated successfully",
      seller: pickFields(seller, sellerView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Demote seller to user
export const demoteSellerToUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    const seller = await prisma.sellers.findUnique({ where: { id: sellerId } });
    if (!seller) {
      return res
        .status(404)
        .json({ success: false, message: "Seller not found" });
    }
    // The row this creates is an account, so its address has to be the compared form or the
    // person an admin just demoted cannot sign in to the account the admin just made: the
    // equality lookup would never find a row with no normalised value, and the probe asks for
    // the exact stored string.
    const address = normaliseEmail(seller.email);
    const existing = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.users.findMany({ where: { emailNormalised: value }, take: 2 }),
        byStoredEmail: (forms) =>
          prisma.users.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      seller.email,
    );
    if (existing.kind === "many") {
      console.error(
        `demoteSellerToUser: ${existing.rows.length} user rows match one address (ids: ${collisionIds(existing.rows)}); refusing the demotion`,
      );
      return res.status(400).json({
        success: false,
        message: "This address matches more than one account. Please contact support.",
      });
    }
    if (existing.kind === "one") {
      return res.status(400).json({
        success: false,
        message: "User with this email already exists",
      });
    }
    const user: any = await prisma.users.create({
      select: userView("adminMutation"),
      data: {
        name: seller.name,
        email: address,
        emailNormalised: address,
        password: seller.password,
        role: "user",
      },
    });
    await retireSeller(sellerId, { purgeProducts: false });
    await auditAdminAction(req, "seller.demote_user", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    });
    res.status(200).json({
      success: true,
      message: "Seller demoted to user",
      user: pickFields(user, userView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Restore soft-deleted seller
export const restoreSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    let seller: any;
    try {
      seller = await prisma.sellers.update({
        select: {
          ...sellerView("adminMutation"),
          // Only what the restore below reads off the shop: its id and the
          // moment it was retired.
          shop: { select: { id: true, deletedAt: true } },
        },
        where: { id: sellerId },
        data: { isDeleted: false, deletedAt: null },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "Seller not found" });
      }
      throw error;
    }
    // What the restore brought back, and what it left behind. The two zeros are
    // different facts: a shop with nothing hidden needs no restore, and a shop
    // whose rows are still hidden is a restore that missed. This handler used to
    // report "Seller, shop, and products restored" for both.
    let broughtBack = 0;
    let stillHidden = 0;
    if (seller.shop) {
      // The moment the shop was retired, captured before it is cleared: the
      // products hidden by that retirement carry the same deletedAt.
      const retiredAt = seller.shop.deletedAt;
      await prisma.shops.update({
        where: { id: seller.shop.id },
        data: { isDeleted: false, deletedAt: null },
      });
      // Only the products the retirement hid come back. Products the seller
      // deleted on purpose carry their own deletedAt and stay deleted.
      //
      // A retirement writes the timestamp onto the products only when it also
      // purges them; a plain retire (and every retire before that stamp
      // existed) leaves them with no date, so the date alone would restore an
      // empty shop. Matching a missing date is safe because the seller's own
      // delete always stamps one.
      const hiddenByRetirement = [
        { deletedAt: null },
        { deletedAt: { isSet: false } },
        ...(retiredAt ? [{ deletedAt: retiredAt }] : []),
      ];
      const restoredProducts = await prisma.products.updateMany({
        where: {
          shopId: seller.shop.id,
          isDeleted: true,
          OR: hiddenByRetirement,
        },
        data: { isDeleted: false, deletedAt: null },
      });
      broughtBack = Number(restoredProducts?.count ?? 0);
      stillHidden = Number(
        await prisma.products.count({
          where: { shopId: seller.shop.id, isDeleted: true },
        }),
      );
    }
    await auditAdminAction(req, "seller.restore", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    });

    let message = "Seller restored";
    if (seller.shop) {
      if (broughtBack === 0 && stillHidden > 0) {
        logger.error(
          `Restore of seller ${sellerId} matched no products while ${stillHidden} are still hidden in shop ${seller.shop.id}`,
        );
        message = `Seller and shop restored, but no products matched the restore and ${stillHidden} are still hidden`;
      } else if (broughtBack === 0) {
        message = "Seller and shop restored; no products were hidden";
      } else {
        message = `Seller, shop and ${broughtBack} product${broughtBack === 1 ? "" : "s"} restored`;
      }
    }

    res.status(200).json({
      success: true,
      message,
      seller: pickFields(seller, sellerView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Get full seller details (with shop and products)
export const getSellerDetails = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    const seller: any = await prisma.sellers.findUnique({
      // A whole-object detail screen, projected explicitly: the view is the
      // response, and the query adds the shop's orders the totals below are
      // summed from, which the response does not carry.
      select: sellerDetailSelect(),
      where: { id: sellerId },
    });
    if (!seller)
      return res
        .status(404)
        .json({ success: false, message: "Seller not found" });

    // The totals below are summed from the query's rows, before the response
    // view drops the shop's orders and products. That is the same decision the
    // user detail makes the other way round, and it is safe here for the same
    // reason it is unsafe there: what leaves is a number, not a row field, so no
    // column the view dropped can ride out inside it.
    let totalShopSales = 0;
    // Distinct buyers, not orders (row 422): a buyer who ordered forty times is
    // one buyer. Counted over the same sale orders as the sales total.
    const buyerIds = new Set<string>();
    if (seller.shop && seller.shop.orders) {
      for (const order of seller.shop.orders) {
        // The shared predicate, not a second spelling of it: this loop used to
        // decide "is this a sale" on its own, which is how the two drifted.
        if (!countsAsSale(order)) continue;
        totalShopSales += netRevenueOf(order);
        if (order.userId) buyerIds.add(String(order.userId));
      }
    }

    let totalProductValue = 0;
    if (seller.shop && seller.shop.products) {
      for (const prod of seller.shop.products) {
        if (!prod.isDeleted) {
          // Row 423: the sale price when there is one, the regular price
          // otherwise - sale_price is optional, so `|| 0` read 0 for every shop
          // not running a discount. A sale price is capped at the regular price,
          // the rule the cart and the charge use.
          const regular = Number(prod.regular_price);
          const sale = prod.sale_price;
          const hasRegular = Number.isFinite(regular);
          totalProductValue +=
            sale != null
              ? hasRegular
                ? Math.min(sale, regular)
                : sale
              : hasRegular
                ? regular
                : 0;
        }
      }
    }

    let totalPurchasesAnalytics = 0;
    if (
      seller.shop &&
      seller.shop.products &&
      seller.shop.products.length > 0
    ) {
      const productIds = seller.shop.products.map((p: any) => p.id);
      const analytics = await prisma.productAnalytics.findMany({
        where: { productId: { in: productIds } },
        select: { purchases: true },
      });
      totalPurchasesAnalytics = analytics.reduce(
        (sum, a) => sum + (a.purchases || 0),
        0,
      );
    }

    res.status(200).json({
      success: true,
      seller: pickFields(seller, sellerView("adminDetail")),
      totalShopSales,
      uniqueBuyersCount: buyerIds.size,
      totalProductValue,
      totalPurchasesAnalytics,
    });
  } catch (error) {
    return next(error);
  }
};

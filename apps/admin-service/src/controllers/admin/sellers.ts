import { checkNameEmail } from "../../utils/name-email";
import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { retireSeller } from "./seller-retirement";
import { ValidationError } from "@packages/error-handler";
import { auditAdminAction } from "../../utils/admin-audit";
import { pathParam } from "@packages/middleware/params";
import { notDeletedRequired } from "@packages/libs/mongo/unset";

// get all sellers
export const getAllSellers = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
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
    const updatedSeller = await prisma.sellers.update({
      omit: { password: true },
      where: { id: sellerId },
      data: {
        isBlocked: !seller.isBlocked,
        blockedAt: !seller.isBlocked ? new Date() : null,
        // A blocked seller must not keep showing a verified badge: the badge
        // is the promise we made to buyers. Unblocking does not hand it back -
        // an admin approves them again through the verification review.
        ...(seller.isBlocked ? {} : { isVerified: false }),
      },
    });
    await auditAdminAction(
      req,
      updatedSeller.isBlocked ? "seller.block" : "seller.unblock",
      { type: "seller", id: sellerId, label: updatedSeller.email },
    );

    res.status(200).json({
      success: true,
      message: `Seller ${updatedSeller.isBlocked ? "blocked" : "unblocked"} successfully`,
      seller: updatedSeller,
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

    let seller;
    try {
      seller = await prisma.sellers.update({
        omit: { password: true },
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

    res
      .status(200)
      .json({ success: true, message: "Seller updated successfully", seller });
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
    const existingUser = await prisma.users.findUnique({
      where: { email: seller.email },
    });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: "User with this email already exists",
      });
    }
    const user = await prisma.users.create({
      omit: { password: true },
      data: {
        name: seller.name,
        email: seller.email,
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
    res
      .status(200)
      .json({ success: true, message: "Seller demoted to user", user });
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

    let seller;
    try {
      seller = await prisma.sellers.update({
        omit: { password: true },
        where: { id: sellerId },
        data: { isDeleted: false, deletedAt: null },
        include: { shop: true },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "Seller not found" });
      }
      throw error;
    }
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
      await prisma.products.updateMany({
        where: {
          shopId: seller.shop.id,
          isDeleted: true,
          OR: hiddenByRetirement,
        },
        data: { isDeleted: false, deletedAt: null },
      });
    }
    await auditAdminAction(req, "seller.restore", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    });

    res.status(200).json({
      success: true,
      message: "Seller, shop, and products restored",
      seller,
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

    const seller = await prisma.sellers.findUnique({
      omit: { password: true },
      where: { id: sellerId },
      include: {
        shop: {
          include: {
            products: true,
            orders: true,
          },
        },
      },
    });
    if (!seller)
      return res
        .status(404)
        .json({ success: false, message: "Seller not found" });

    let totalShopSales = 0;
    let totalBuyerPurchases = 0;
    if (seller.shop && seller.shop.orders) {
      for (const order of seller.shop.orders) {
        if (!order.isDeleted && order.status === "Paid") {
          totalShopSales += order.total || 0;
          totalBuyerPurchases += 1;
        }
      }
    }

    let totalProductValue = 0;
    if (seller.shop && seller.shop.products) {
      for (const prod of seller.shop.products) {
        if (!prod.isDeleted) {
          totalProductValue += prod.sale_price || 0;
        }
      }
    }

    let totalPurchasesAnalytics = 0;
    if (
      seller.shop &&
      seller.shop.products &&
      seller.shop.products.length > 0
    ) {
      const productIds = seller.shop.products.map((p) => p.id);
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
      seller,
      totalShopSales,
      uniqueBuyersCount: totalBuyerPurchases,
      totalProductValue,
      totalPurchasesAnalytics,
    });
  } catch (error) {
    return next(error);
  }
};

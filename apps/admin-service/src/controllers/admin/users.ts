import { checkNameEmail } from "../../utils/name-email";
import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { collisionIds, findByAddress, normaliseEmail } from "@packages/utils/email";
import { auditAdminAction } from "../../utils/admin-audit";
import {
  pickFields,
  pickUserDetail,
  sellerView,
  userDetailSelect,
  userView,
} from "@packages/libs/user-view";
import { pathParam } from "@packages/middleware/params";
import { notDeletedRequired } from "@packages/libs/mongo/unset";
import {
  SALE_ORDER_STATUS,
  revenueOf,
} from "@packages/utils/order-status";
import { moneyStateOfStoredRow } from "@packages/utils/order-state";

// get all users
export const getAllUsers = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;
    const showDeleted = req.query.showDeleted === "true";
    // `isDeleted: false` is an equality, so a user row written before the
    // column existed matched neither branch and was invisible in both lists.
    // The live branch is the shared not-deleted predicate, and it is not a fix
    // for those rows: measured, `{ isDeleted: { not: true } }` returns only
    // rows carrying false, so it reaches rows written with the column and cannot
    // reach a row written before it existed. The backfill is what fixes them
    // (row 276 open, row 247 partial). The deleted branch stays an equality on
    // true.
    const where = showDeleted ? { isDeleted: true } : { ...notDeletedRequired };

    const [users, totalUsers] = await Promise.all([
      prisma.users.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          createdAt: true,
          isDeleted: true,
          isBlocked: true,
          blockedAt: true,
          deletedAt: true,
        },
      }),
      prisma.users.count({ where }),
    ]);

    const totalPages = Math.ceil(totalUsers / limit);
    res.status(200).json({
      success: true,
      data: users,
      meta: {
        totalUsers,
        currentPage: page,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// An admin cannot delete or block their own account: when they are the only
// admin that locks everyone out of the panel, and restoring needs another admin.
const actingAdminId = (req: any): string | null => req?.user?.id ?? null;

// Block/Unblock user
export const blockUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = pathParam(req, "userId");
    const { isBlocked } = req.body;

    if (!/^[0-9a-fA-F]{24}$/.test(userId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid userId format" });
    }
    if (typeof isBlocked !== "boolean") {
      return res
        .status(400)
        .json({ status: "error", message: "isBlocked must be a boolean" });
    }
    if (isBlocked && actingAdminId(req) === userId) {
      return res
        .status(400)
        .json({ status: "error", message: "You cannot block your own account." });
    }

    let user: any;
    try {
      user = await prisma.users.update({
        select: userView("adminMutation"),
        where: { id: userId },
        data: { isBlocked, blockedAt: isBlocked ? new Date() : null },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "User not found" });
      }
      throw error;
    }

    await auditAdminAction(req, isBlocked ? "user.block" : "user.unblock", {
      type: "user",
      id: userId,
      label: user.email,
    });

    res.status(200).json({
      success: true,
      message: `User ${isBlocked ? "blocked" : "unblocked"} successfully`,
      user: pickFields(user, userView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Delete user
export const deleteUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = pathParam(req, "userId");

    if (!/^[0-9a-fA-F]{24}$/.test(userId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid userId format" });
    }
    if (actingAdminId(req) === userId) {
      return res
        .status(400)
        .json({ status: "error", message: "You cannot delete your own account." });
    }

    const deleted = await prisma.users.update({
      where: { id: userId },
      data: { isDeleted: true, deletedAt: new Date() },
    });
    // The log stream names the account it touched, the way user.update does;
    // the durable row keeps ids only.
    await auditAdminAction(req, "user.delete", {
      type: "user",
      id: userId,
      label: deleted.email,
    });


    // The user goes; their orders do not. Soft-deleting every order took Paid
    // and delivered ones out of the seller's hands with no refund, no notice
    // and no stock release, and the buyer could never cancel them afterwards
    // because cancelOrder refuses a deleted order. A seller still has to
    // fulfil what was paid for, and their order list has to show it (a deleted
    // buyer renders as a deleted customer). Orders still waiting for payment
    // are left to the lifecycle cron, which abandons them and releases their
    // stock on its own schedule.
    res
      .status(200)
      .json({ success: true, message: "User soft deleted; their orders are untouched" });
  } catch (error) {
    return next(error);
  }
};

// Update user
export const updateUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = pathParam(req, "userId");
    const { name, email, role } = req.body;

    const fieldError = checkNameEmail(req.body);
    if (fieldError) {
      return res.status(400).json({ status: "error", message: fieldError });
    }

    if (!/^[0-9a-fA-F]{24}$/.test(userId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid userId format" });
    }
    // The only admin must not be able to demote themselves (same rule as delete and block).
    if (role !== undefined && actingAdminId(req) === userId && role !== "admin") {
      return res
        .status(400)
        .json({ status: "error", message: "You can't change your own role." });
    }
    // the role column only knows these two (a seller is a separate account type)
    const VALID_ROLES = ["admin", "user"];
    if (role !== undefined && !VALID_ROLES.includes(role)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid role value" });
    }

    // What it was before, so the audit entry can say what changed. A role
    // change to admin is the one that must never go unrecorded.
    const before = await prisma.users.findUnique({
      where: { id: userId },
      select: { name: true, email: true, role: true },
    });

    let user: any;
    try {
      user = await prisma.users.update({
        select: userView("adminMutation"),
        where: { id: userId },
        data: { name, email, role },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "User not found" });
      }
      if (error?.code === "P2002") {
        return res
          .status(400)
          .json({ success: false, message: "Email is already in use" });
      }
      throw error;
    }

    // Field names for name and email (the values are personal data and live
    // on the user), the actual before and after for the role.
    const changed = (["name", "email", "role"] as const).filter(
      (field) => before && req.body[field] !== undefined && before[field] !== req.body[field],
    );
    await auditAdminAction(
      req,
      "user.update",
      { type: "user", id: userId, label: user.email },
      {
        changedFields: changed,
        ...(changed.includes("role") ? { roleFrom: before?.role, roleTo: role } : {}),
      },
    );

    res.status(200).json({
      success: true,
      message: "User updated successfully",
      user: pickFields(user, userView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Restore soft-deleted user
export const restoreUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = pathParam(req, "userId");

    if (!/^[0-9a-fA-F]{24}$/.test(userId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid userId format" });
    }

    let restored: { email: string } | undefined;
    try {
      restored = await prisma.users.update({
        where: { id: userId },
        data: { isDeleted: false, deletedAt: null },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "User not found" });
      }
      throw error;
    }
    // The user comes back; their orders are left exactly as they are. Deleting
    // a user no longer touches their orders (see deleteUser), so an unfiltered
    // restore here would resurrect the abandoned orders the lifecycle cron
    // deliberately retired, and would hand back history nobody deleted.
    await auditAdminAction(req, "user.restore", {
      type: "user",
      id: userId,
      label: restored?.email,
    });

    res
      .status(200)
      .json({ success: true, message: "User restored; their orders are untouched" });
  } catch (error) {
    return next(error);
  }
};

// Get full user details (with orders)
export const getUserDetails = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = pathParam(req, "userId");

    if (!/^[0-9a-fA-F]{24}$/.test(userId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid userId format" });
    }

    const user = await prisma.users.findUnique({
      // The detail panel's columns, plus the four order fields it prints. A
      // column added to `users` later must not arrive here by default.
      // The orders' view, plus the fold's snapshot. The snapshot is NOT added to
      // `userDetailSelect()`, because that function is also the view `pickUserDetail` projects the
      // response through: adding it there would put it on the wire. Widened here and dropped by the
      // picker, which is the boundary - and a case drives this route and asserts the absence.
      select: {
        ...userDetailSelect(),
        orders: {
          select: { ...userDetailSelect().orders.select, stateProjection: true, stateVersion: true },
        },
      },
      where: { id: userId },
    });
    if (!user)
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    // The panel's Orders and Total Spent are the customer's lifetime value, so
    // they count only the orders that took money. The whole list still goes out:
    // a support agent needs to see the cancelled and unpaid ones too, and the
    // figures are computed here so no client can total them differently.
    //
    // Counted over the picked rows, not the query's: the summary is a count and
    // a sum of columns the panel already receives, and reading them from the
    // picked list keeps it from becoming a way for a column outside the view to
    // reach the response.
    const picked = pickUserDetail(user);
    const paidOrders = picked.orders.filter(
      (order: any) => order.status === SALE_ORDER_STATUS,
    );

    res.status(200).json({
      success: true,
      user: {
        ...picked,
        ordersSummary: {
          paidOrders: paidOrders.length,
          paidTotal: paidOrders.reduce(
            (sum: number, order: any) => sum + revenueOf(order, moneyStateOfStoredRow(order)),
            0,
          ),
        },
      },
    });
  } catch (error) {
    return next(error);
  }
};

// Promote user to seller
export const promoteUserToSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = pathParam(req, "userId");

    if (!/^[0-9a-fA-F]{24}$/.test(userId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid userId format" });
    }

    const user = await prisma.users.findUnique({ where: { id: userId } });
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }
    // Case-insensitive, and the row this creates carries the compared form: an exact check would
    // miss a normalised twin and a create without the field would strand the account it makes.
    const address = normaliseEmail(user.email);
    const existing = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.sellers.findMany({ where: { emailNormalised: value }, take: 2 }),
        byStoredEmail: (forms) =>
          prisma.sellers.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      user.email,
    );
    if (existing.kind === "many") {
      console.error(
        `promoteUserToSeller: ${existing.rows.length} seller rows match one address (ids: ${collisionIds(existing.rows)}); refusing the promotion`,
      );
      return res.status(400).json({
        success: false,
        message: "This address matches more than one account. Please contact support.",
      });
    }
    if (existing.kind === "one") {
      return res
        .status(400)
        .json({ success: false, message: "User is already a seller." });
    }

    const { phone_number, country } = req.body;
    if (!phone_number || !country) {
      return res.status(400).json({
        success: false,
        message: "phone_number and country are required to promote to seller",
      });
    }
    // Store and compare the same canonical digit-only form registration uses,
    // or a formatted duplicate slips past and the unique constraint 500s.
    const normalizedPhone = String(phone_number).replace(/[^0-9]/g, "");
    const phoneInUse = await prisma.sellers.findFirst({
      where: { phone_number: { in: [phone_number, normalizedPhone] } },
      select: { id: true },
    });
    if (phoneInUse) {
      return res.status(409).json({
        success: false,
        message: "A seller already uses this phone number",
      });
    }
    let seller;
    try {
      seller = await prisma.sellers.create({
        select: sellerView("adminMutation"),
        data: {
          name: user.name,
          email: address,
          emailNormalised: address,
          phone_number: normalizedPhone,
          country,
          password: user.password,
        },
      });
    } catch (error: any) {
      if (error?.code === "P2002") {
        return res.status(409).json({
          success: false,
          message: "A seller already uses this phone number",
        });
      }
      throw error;
    }
    await prisma.users.update({
      where: { id: userId },
      data: { isDeleted: true },
    });
    await auditAdminAction(req, "user.promote_seller", {
      type: "user",
      id: userId,
      label: user.email,
    }, { newSellerId: seller.id });

    res
      .status(200)
      .json({
        success: true,
        message: "User promoted to seller",
        seller: pickFields(seller, sellerView("adminMutation")),
      });
  } catch (error) {
    return next(error);
  }
};

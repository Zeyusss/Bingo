import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { ValidationError } from "@packages/error-handler";
import { retireSeller } from "./seller-retirement";
import { auditAdminAction } from "../../utils/admin-audit";
import { pathParam } from "@packages/middleware/params";

//get all admins
export const getAllAdmins = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const admins = await prisma.users.findMany({
      omit: { password: true },
      where: {
        role: "admin",
      },
    });

    res.status(201).json({
      success: true,
      admins,
    });
  } catch (error) {
    return next(error);
  }
};

//add new admin
export const addNewAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { email, role } = req.body;

    if (!email) return next(new ValidationError("Email is required"));
    const VALID_ROLES = ["admin", "user", "seller"];
    if (!role || !VALID_ROLES.includes(role)) {
      return next(new ValidationError("Invalid role value"));
    }

    const isUser = await prisma.users.findUnique({ where: { email } });
    if (!isUser) {
      return next(new ValidationError("Something went wrong!"));
    }

    const updateRole = await prisma.users.update({
      omit: { password: true },
      where: { email },
      data: {
        role,
      },
    });

    await auditAdminAction(req, "admin.role_change", {
      type: "admin",
      id: updateRole.id,
      label: updateRole.email,
    }, { newRole: role });

    res.status(200).json({
      success: true,
      updateRole,
    });
  } catch (error) {
    return next(error);
  }
};

// Promote seller to admin
export const promoteSellerToAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");
    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid seller id format" });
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
        role: "admin",
      },
    });
    await retireSeller(sellerId, { purgeProducts: false });
    await auditAdminAction(req, "seller.promote_admin", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    }, { newAdminId: user.id });

    res
      .status(200)
      .json({ success: true, message: "Seller promoted to admin", user });
  } catch (error) {
    return next(error);
  }
};

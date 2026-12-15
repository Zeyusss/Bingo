import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { collisionIds, findByAddress, normaliseEmail } from "@packages/utils/email";
import { ValidationError } from "@packages/error-handler";
import { retireSeller } from "./seller-retirement";
import { auditAdminAction } from "../../utils/admin-audit";
import { pathParam } from "@packages/middleware/params";
import { pickFields, userView } from "@packages/libs/user-view";

//get all admins
export const getAllAdmins = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const admins = await prisma.users.findMany({
      // The staff screen's columns, not the row minus its password: a column
      // added to `users` later must not arrive here by default.
      select: userView("adminList"),
      where: {
        role: "admin",
      },
    });

    res.status(201).json({
      success: true,
      admins: admins.map((admin: any) => pickFields(admin, userView("adminList"))),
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

    // The address is an identifier here too: one case-insensitive read reaches a row stored with
    // a capital, and `take: 2` lets this code see an address that matches two rows instead of
    // silently changing the role of whichever one a single-result query returned.
    const match = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.users.findMany({
            where: { emailNormalised: value },
            take: 2,
          }),
        byStoredEmail: (forms) =>
          prisma.users.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      email,
    );
    if (match.kind === "many") {
      console.error(
        `addNewAdmin: ${match.rows.length} user rows match one address (ids: ${collisionIds(match.rows)}); refusing the role change`,
      );
      return next(
        new ValidationError("This address matches more than one account. Please contact support."),
      );
    }
    if (match.kind === "none") {
      return next(new ValidationError("Something went wrong!"));
    }

    // Keyed on the row's id, never on the address it matched: the two can differ in case.
    const updateRole: any = await prisma.users.update({
      select: userView("adminMutation"),
      where: { id: match.row.id },
      data: { role },
    });
    // Convergence is best effort and runs after the role change, so an address another row
    // already holds (P2002) cannot fail an operator's action.
    if (match.stored !== match.normalised) {
      try {
        await prisma.users.updateMany({
          where: { id: match.row.id, email: match.stored },
          // Both forms in one write: the address as stored, and the value every lookup asks for.
          data: { email: match.normalised, emailNormalised: match.normalised },
        });
      } catch (error: any) {
        console.error(
          `addNewAdmin: could not converge user ${match.row.id} to the normalised address (${String(error?.code ?? error)}); the role change stands`,
        );
      }
    }

    await auditAdminAction(req, "admin.role_change", {
      type: "admin",
      id: updateRole.id,
      label: updateRole.email,
    }, { newRole: role });

    res.status(200).json({
      success: true,
      updateRole: pickFields(updateRole, userView("adminMutation")),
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
    // The seller row's own form is the address, not the spelling of it, and the check has to be
    // case-insensitive for exactly that reason: an exact normalised match is what misses a user
    // row written before this landed, and the answer here would be a second account for one
    // address - silently.
    const address = normaliseEmail(seller.email);
    const existing = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.users.findMany({
            where: { emailNormalised: value },
            take: 2,
          }),
        byStoredEmail: (forms) =>
          prisma.users.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      seller.email,
    );
    if (existing.kind === "many") {
      console.error(
        `promoteSellerToAdmin: ${existing.rows.length} user rows match the seller's address (ids: ${collisionIds(existing.rows)}); refusing the promotion`,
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
      .json({
        success: true,
        message: "Seller promoted to admin",
        user: pickFields(user, userView("adminMutation")),
      });
  } catch (error) {
    return next(error);
  }
};

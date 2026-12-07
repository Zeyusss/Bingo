// Admin moderation of any product. These are their own controllers and their
// own routes: the dashboard's Edit / Delete / Restore used to call the seller
// endpoints, which demand a verified seller who owns the product, so every one
// of them answered 403.
import { NextFunction, Response } from "express";
import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { sendLog } from "@packages/libs/logs/send-logs";
import { safeAuditMetadata, writeAuditLog } from "@packages/libs/audit/audit-log";
import {
  applyProductUpdate,
  removeProduct,
  restoreRemovedProduct,
} from "./products";
import { pathParam } from "@packages/middleware/params";

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

const audit = async (
  req: any,
  action: string,
  productId: string,
  extra: Record<string, any> = {},
) => {
  // The operator, from `req.user`. isAdmin has already put the admin there - it
  // fills `req.user` from `req.admin` when the admin arrived as a bearer behind a
  // live buyer cookie - so these three records do not need to choose between the
  // two. The `req.admin?.id ?? req.user?.id` copies that used to be here were the
  // fix for exactly that bug, and kept in place they would hide a regression of
  // that line: every record would quietly fall back to the buyer again.
  const actorId = req.user.id;
  await writeAuditLog({
    actorType: "admin",
    actorId,
    action: `product.${action}`,
    targetType: "product",
    targetId: productId,
    metadata: safeAuditMetadata(extra),
    requestId: req.requestId,
  });
  return sendLog({
    type: "info",
    message: `Admin ${action} product`,
    source: "product-service",
    requestId: req.requestId,
    userId: actorId,
    metadata: { action, productId, adminId: actorId, ...extra },
  }).catch((err) =>
    // The audit row is the record that survives, and it was written by the await
    // above: this line is only ever about the copy sent to the log stream. Saying
    // "failed to write admin audit log" here sends whoever reads it looking for a
    // row that exists, and hides the one thing that is actually missing. So it
    // names the copy, the audit record it belongs to, and the request that ties
    // the two together.
    // The values are arguments rather than part of the format string: `action`
    // comes from the route, so a % in it would otherwise be read as a format
    // directive and the sentence a reader sees would be built from the request
    // rather than from the code.
    console.error(
      "%s",
      `Could not copy admin product ${action} (product ${productId}) to the log stream; the audit row product.${action} was written. requestId ${req.requestId ?? "none"}:`,
      err,
    ),
  );
};

export const adminDeleteProduct = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const productId = pathParam(req, "productId");
    if (!OBJECT_ID.test(productId)) {
      return next(new ValidationError("Invalid productId format"));
    }

    const product = await prisma.products.findUnique({
      where: { id: productId },
      select: { id: true, title: true, shopId: true, isDeleted: true },
    });
    if (!product) {
      return next(new ValidationError("Product not found"));
    }

    await audit(req, "delete", productId, { title: product.title, shopId: product.shopId });
    return removeProduct(productId, res, next);
  } catch (error) {
    return next(error);
  }
};

export const adminRestoreProduct = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const productId = pathParam(req, "productId");
    if (!OBJECT_ID.test(productId)) {
      return next(new ValidationError("Invalid productId format"));
    }

    const product = await prisma.products.findUnique({
      where: { id: productId },
      select: { id: true, title: true, shopId: true },
    });
    if (!product) {
      return next(new ValidationError("Product not found"));
    }

    await audit(req, "restore", productId, { title: product.title, shopId: product.shopId });
    return restoreRemovedProduct(productId, res, next);
  } catch (error) {
    return next(error);
  }
};

export const adminUpdateProduct = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const productId = pathParam(req, "productId");
    if (!OBJECT_ID.test(productId)) {
      return next(new ValidationError("Invalid productId format"));
    }

    const existingProduct = await prisma.products.findUnique({
      where: { id: productId },
    });
    if (!existingProduct) {
      return next(new ValidationError("Product not found"));
    }

    await audit(req, "update", productId, {
      title: existingProduct.title,
      shopId: existingProduct.shopId,
      fields: Object.keys(req.body ?? {}),
    });
    return applyProductUpdate(productId, req.body, existingProduct, res, next);
  } catch (error) {
    return next(error);
  }
};

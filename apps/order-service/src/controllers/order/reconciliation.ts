import { Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { pathParam } from "@packages/middleware/params";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { heldUnitsByProduct } from "../../utils/stock-reservation";
import {
  describeShortfalls,
  shortfallsAtClear,
  totalByProduct,
  type OrderLine,
} from "../../utils/reconciliation-stock";
import { sendApiError } from "@packages/error-handler/send-api-error";

const logger = createLogger("order-service");

/**
 * The one action that clears a reconciliation stamp (row 206/215).
 *
 * A paid order whose units were already given back is stamped by the webhook and
 * left where it is, and claimableOrderWhere then refuses to complete it. Nothing
 * cleared that stamp, so the order was unclaimable for good and the only record
 * of why was a notification nobody could act on.
 *
 * Clearing is not bookkeeping: it puts the order back in front of the completion
 * path, which is what takes the units. So the units are re-checked here, at the
 * moment of clearing, and the clear is refused while they are still short.
 */
export const clearReconciliation = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    // The route names this function once and carries isAdmin, so the caller is
    // an admin by construction. Enforcing it here as well keeps the handler safe
    // to reuse, and it is `req.user` - the identity the audit row below is filed
    // against - not `req.role`, which is "admin" from whichever token was
    // primary.
    if (req.user?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Forbidden." });
    }

    const orderId = pathParam(req, "orderId");
    if (!orderId) {
      return next(new ValidationError("Order ID is required."));
    }
    if (!/^[0-9a-fA-F]{24}$/.test(orderId)) {
      return next(new NotFoundError("Invalid order ID format."));
    }

    // A person has to say what changed. The reason is free text, so it stays on
    // the order; the audit row keeps only fixed-vocabulary values.
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 5) {
      return sendApiError(
        res,
        400,
        "A reason is required: say what changed, and it will be kept on the order.",
      );
    }

    // The lines live on order_items, not on the order: without this include the
    // read returns no `items`, the shortfall check has nothing to compare and a
    // clear goes through blind - the one failure this action exists to prevent.
    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order || order.isDeleted) {
      return next(new NotFoundError("Order not found."));
    }
    if (!order.needsReconciliationAt) {
      return sendApiError(
        res,
        409,
        "This order is not waiting for reconciliation, so there is nothing to clear.",
      );
    }

    const lines: Array<OrderLine> = order.items ?? [];
    const held = order.sessionId
      ? await heldUnitsByProduct(order.sessionId)
      : new Map<string, number>();
    const productIds = [...totalByProduct(lines).keys()];
    const products = productIds.length
      ? await prisma.products.findMany({
          where: { id: { in: productIds } },
          select: { id: true, stock: true },
        })
      : [];
    const available = new Map<string, number>(
      products.map((product: any) => [product.id, Number(product.stock ?? 0)]),
    );

    const short = shortfallsAtClear(lines, held, available);
    if (short.length > 0) {
      logger.warning(
        `Reconciliation clear refused for order ${order.id} (session ${order.sessionId ?? "none"}): ${describeShortfalls(short)}`,
      );
      return sendApiError(
        res,
        409,
        `The units this order needs are still not there: ${describeShortfalls(short)}. Restock or re-source them, then clear it.`,
      );
    }

    // Claimed on the stamp that was read, so a second admin clearing at the same
    // moment writes nothing here instead of overwriting who cleared it first.
    const cleared = await prisma.orders.updateMany({
      where: { id: order.id, needsReconciliationAt: order.needsReconciliationAt },
      data: {
        // Null, not absent: claimableOrderWhere accepts both, and this keeps the
        // order's own record of what happened readable.
        needsReconciliationAt: null,
        reconciliationClearedAt: new Date(),
        reconciliationClearedBy: req.user.id,
        reconciliationClearedReason: reason.slice(0, 500),
      },
    });
    if (cleared.count === 0) {
      return sendApiError(
        res,
        409,
        "This order was cleared a moment ago. Reload it before acting again.",
      );
    }

    await writeAuditLog({
      actorType: "admin",
      actorId: req.user.id,
      shopId: order.shopId,
      action: "order.reconciliation_cleared",
      targetType: "order",
      targetId: order.id,
      metadata: { status: order.status },
      requestId: req.requestId ?? null,
    });

    logger.info(
      `Reconciliation cleared for order ${order.id} by admin ${req.user.id}: ${reason.slice(0, 200)}`,
    );

    return res.status(200).json({
      success: true,
      message:
        "Order cleared. It can be completed again, and it no longer carries the reconciliation stamp.",
      order: { id: order.id, status: order.status },
    });
  } catch (error) {
    return next(error);
  }
};

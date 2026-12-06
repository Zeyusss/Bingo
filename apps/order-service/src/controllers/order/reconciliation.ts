import { Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { pathParam } from "@packages/middleware/params";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { heldUnitsByProduct } from "../../utils/stock-reservation";
import {
  describeShortfalls,
  shortfallsAtClear,
  totalByProduct,
  type OrderLine,
} from "../../utils/reconciliation-stock";
import { completeOrders, OutOfStockError } from "./shared";
import { stampedOrderStatuses } from "../../utils/reconciliation-statuses";
import { refundAlreadyReturned } from "../../utils/reconciliation-money";

const logger = createLogger("order-service");

/**
 * The one action that clears a reconciliation stamp (rows 206/215), and the
 * thing that finishes the order it was stamped for.
 *
 * A paid order whose units were already given back is stamped by the webhook and
 * left where it is, and claimableOrderWhere then refuses to complete it. Nothing
 * cleared that stamp, so the order was unclaimable for good and the only record
 * of why was a notification nobody could act on.
 *
 * Clearing the stamp alone would not have been enough: completeOrders has two
 * callers, the COD placement and the webhook, and for a stamped card order the
 * webhook was answered a day ago. Removing the stamp would leave the work to a
 * caller that is not coming, and the lifecycle sweep would eventually read the
 * abandoned order's intent, see it succeeded, and queue a refund under whoever
 * cleared it. So this action completes the order itself, through the same
 * completeOrders the webhook and the COD path use.
 *
 * The units are re-checked first, at the moment of clearing: completion is what
 * takes them, so a clear that cannot be fulfilled is refused rather than left to
 * spend another buyer's hold. If completion then fails, the transaction rolled
 * back, so the order keeps its stamp and nothing is half-done.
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

    // The money decides this, not the stamp. A refund issued by hand in the
    // payment provider writes no status on the order, so the claim below would
    // still match and the order would complete with the buyer already paid back.
    // Refuse while the money is returned or on its way back, and leave the stamp
    // where it is: the row stays in the queue with its reason.
    // Required here rather than imported at the top: processRefund builds a
    // Stripe client at module load, and a deployment with no card key must still
    // be able to load this controller. Same pattern as payment-provider.ts.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { refundStateAtProvider } = require("../../utils/processRefund");
    const providerState = await refundStateAtProvider({
      id: order.id,
      paymentMethod: order.paymentMethod ?? null,
      paymentIntentId: order.paymentIntentId ?? null,
      total: Number(order.total ?? 0),
    });
    const moneyRefused = refundAlreadyReturned(order, providerState);
    if (moneyRefused) {
      logger.warning(
        `Reconciliation clear refused for order ${order.id}: money already returned (refundStatus ${order.refundStatus ?? "none"}, refundedMinor ${order.refundedMinor ?? 0}, provider ${providerState}).`,
      );
      return sendApiError(
        res,
        409,
        `${moneyRefused} Nothing was changed and the reconciliation stamp is still on it.`,
      );
    }

    const lines: Array<OrderLine> = order.items ?? [];
    // An order with no lines passes every stock check and then completes with
    // nothing taken, which would make the response's "its stock was taken from
    // what is available now" false. Refuse instead: there is nothing to check.
    if (lines.length === 0) {
      return sendApiError(
        res,
        409,
        "This order has no items recorded, so there is no stock to take for it. The reconciliation stamp is still on it.",
      );
    }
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

    // held >= needed passes here, while the completion below converts the
    // session's whole held row (commitReservation) and the response at the end
    // says the units came from available stock. The two disagree about who owns
    // a hold larger than the order needs. Unreachable today: a held row is
    // written from the cart that becomes the order, a stranded order has held 0
    // because the sweep released it, and a partial hold is refused here. The
    // note on commitReservation says what would have to change, and why taking
    // the excess there would be the wrong repair.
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

    // Completion needs the buyer's id: it is what the cart cleanup and the
    // coupon redemption are filed against. A row without one would throw out of
    // findUnique as a 500, so it is refused here with the stamp left alone.
    if (!order.userId) {
      return sendApiError(
        res,
        409,
        "This order has no buyer recorded, so it cannot be completed here. The reconciliation stamp is still on it.",
      );
    }

    const buyer = await prisma.users.findUnique({
      where: { id: order.userId },
      select: { id: true, name: true, email: true },
    });
    if (!buyer) {
      return sendApiError(
        res,
        409,
        "The buyer's account is gone, so this order cannot be completed here. Nothing was changed and the stamp is still on it.",
      );
    }

    // One atomic claim, in completeOrders' own transaction: the status it may
    // complete from, the stock taken, and the stamp cleared as part of the same
    // write. A failure there rolls the whole thing back, so the order is never
    // left cleared and incomplete - which would be worse than stamped, because
    // the sweep would find it abandoned with a live intent and refund it.
    let completed: Array<any> = [];
    try {
      completed = await completeOrders(
        [order],
        buyer,
        {
          status: "Paid",
          ...(order.paymentIntentId ? { paymentIntentId: order.paymentIntentId } : {}),
          paymentMethod: order.paymentMethod ?? "Credit Card",
          // Cleared in the same update that claims the order. Null, not absent:
          // claimableOrderWhere accepts both, and this keeps the order's own
          // record of what happened readable.
          needsReconciliationAt: null,
          reconciliationClearedAt: new Date(),
          reconciliationClearedBy: req.user.id,
          reconciliationClearedReason: reason.slice(0, 500),
        },
        order.paymentMethod ?? "Credit Card",
        // A stamped order is abandoned or still pending_payment, and both are
        // this action's to complete. The list is the writer's own, so a status
        // the webhook starts stamping cannot go silently unclearable.
        stampedOrderStatuses(),
        // Stock only: the response tells the admin the units came from what is
        // available now, so this caller does not get the reservedStock fallback.
        { claimStampedOrder: true, stockOnly: true },
      );
    } catch (error) {
      if (error instanceof OutOfStockError) {
        logger.warning(
          `Reconciliation clear refused for order ${order.id}: completion ran out of stock for ${error.productId ?? "a product"} between the check and the claim. Nothing was changed.`,
        );
        return sendApiError(
          res,
          409,
          "The order could not be completed: its units ran out between the check and the completion. Nothing was changed and the reconciliation stamp is still on it.",
        );
      }
      throw error;
    }

    if (completed.length === 0) {
      // The claim matched nothing: the order moved on (completed, cancelled or
      // refunded by someone else) between the read and here. Nothing was
      // written, so the stamp - if the row still exists - is untouched.
      return sendApiError(
        res,
        409,
        "This order is no longer waiting to be completed: it may already have been completed, cancelled or refunded. Nothing was changed. Reload it before acting again.",
      );
    }

    await writeAuditLog({
      actorType: "admin",
      actorId: req.user.id,
      shopId: order.shopId,
      action: "order.reconciliation_cleared",
      targetType: "order",
      targetId: order.id,
      metadata: { status: "Paid", completed: true },
      requestId: req.requestId ?? null,
    });

    logger.info(
      `Reconciliation cleared and order ${order.id} completed by admin ${req.user.id}: ${reason.slice(0, 200)}`,
    );

    return res.status(200).json({
      success: true,
      message:
        "Order completed. Its stock was taken from what is available now, and it no longer carries the reconciliation stamp.",
      order: { id: order.id, status: "Paid" },
    });
  } catch (error) {
    return next(error);
  }
};

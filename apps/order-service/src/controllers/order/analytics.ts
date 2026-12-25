import { NextFunction, Response } from "express";
import { sendApiError } from "@packages/error-handler/send-api-error";
import prisma from "@packages/libs/prisma";
import { fetchProductLineTotals, fetchRefundedLineDeductions } from "../../utils/product-line-totals";
import {
  NET_MONEY_SELECT,
  netSaleOrderWhere,
  revenueOf,
} from "@packages/utils/order-status";
import { moneyStateOfStoredRow } from "@packages/utils/order-state";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";

// ─── Seller abandonment analytics ────────────────────────────────────────────
// The abandoned read below deliberately does not filter on isDeleted.
//
// The nightly abandoned-order cleanup in
// apps/order-service/src/jobs/order-lifecycle.job.ts soft-deletes abandoned
// orders older than CLEANUP_AGE_DAYS, and its own comment says it does so while
// preserving them for analytics. This read is
// that analytics. Filtering on `isDeleted: false` here is what made the card
// decay: after thirty days every abandoned order left the denominator while the
// paid orders stayed, so the conversion rate climbed towards 100% and
// revenueLost fell to zero on a shop that still had carts left behind.
//
// The disagreement is between one job's retention decision and this reader's
// meaning of isDeleted, not a mistake in either on its own: the flag means "out
// of the live collection", and for an abandonment count the history is the
// point.
//
// This endpoint is display-only. Never reuse these reads for a money path:
// `isDeleted: false` is exactly what keeps a soft-deleted order out of the
// refund, reconciliation and totals paths, and those must keep it.
export const getSellerAbandonmentAnalytics = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const shop = await prisma.shops.findUnique({
      where: { sellerId: req.seller.id },
    });
    if (!shop) {
      return sendApiError(res, 404, MONEY_REFUSALS.noShopOnRead);
    }

    const shopId = shop.id;

    // Both figures come from one aggregate each: the database groups the shop's
    // line items by product, so one row per product comes back and no order
    // document or line item is loaded here (row 296).
    //
    // The paid read keeps `isDeleted: false` - the asymmetry row 271 states: on a
    // money-side figure the flag keeps its meaning, and nothing soft-deletes a
    // paid order today, so it changes no number. The abandoned read does not
    // filter on it; see the note above this handler.
    const [paidTotals, refundDeductions, abandonedTotals, paidOrderCount, abandonedOrderCount, awaitingPaymentOrderCount, cancelledOrderCount] = await Promise.all([
      fetchProductLineTotals(shopId, "Paid", { includeDeleted: false }),
      // Row 416: Revenue Earned is what the seller keeps, so the refunded part of
      // each refunded order comes off its products.
      fetchRefundedLineDeductions(shopId),
      fetchProductLineTotals(shopId, "abandoned", { includeDeleted: true }),
      // The conversion rate is per order rather than per product, so it is
      // counts. `count` reads no documents.
      prisma.orders.count({ where: { shopId, status: "Paid", isDeleted: false } }),
      prisma.orders.count({ where: { shopId, status: "abandoned" } }),
      // The third bucket, and the one this rate was missing: a checkout that
      // started and has not finished. `pending_payment` is a session with no
      // money behind it yet and `Pending` is cash on delivery waiting at the
      // door - both were in neither term of "paid plus abandoned", so a COD-heavy
      // shop read a completion rate over the orders that had already resolved and
      // the drop-off before abandonment could not appear at all (row 410).
      prisma.orders.count({
        where: { shopId, status: { in: ["pending_payment", "Pending"] }, isDeleted: false },
      }),
      // A cancelled order started and has a row, so it belongs in the
      // denominator. Dropping it raised the rate for the shops that cancel most.
      // It has no card of its own: it is neither abandoned nor awaiting payment.
      prisma.orders.count({ where: { shopId, status: "Cancelled", isDeleted: false } }),
    ]);

    // Build per-product stats
    const productStats: Record<string, {
      productId: string;
      paidCount: number;
      abandonedCount: number;
      revenueEarned: number;
      revenueLost: number;
    }> = {};

    const rowFor = (productId: string) => {
      if (!productStats[productId]) {
        productStats[productId] = {
          productId,
          paidCount: 0,
          abandonedCount: 0,
          revenueEarned: 0,
          revenueLost: 0,
        };
      }
      return productStats[productId];
    };

    for (const [productId, totals] of paidTotals) {
      const row = rowFor(productId);
      row.paidCount += totals.quantity;
      row.revenueEarned += totals.revenue - (refundDeductions.get(productId) ?? 0);
    }

    for (const [productId, totals] of abandonedTotals) {
      const row = rowFor(productId);
      row.abandonedCount += totals.quantity;
      row.revenueLost += totals.revenue;
    }

    // Fetch product titles for the response
    const productIds = Object.keys(productStats);
    const products = await prisma.products.findMany({
      where: { id: { in: productIds } },
      select: { id: true, title: true },
    });
    const productTitleById = new Map(products.map((p) => [p.id, p.title]));

    const stats = Object.values(productStats).map((s) => ({
      productId: s.productId,
      productTitle: productTitleById.get(s.productId) || 'Unknown Product',
      paidCount: s.paidCount,
      abandonedCount: s.abandonedCount,
      conversionRate: s.paidCount + s.abandonedCount > 0
        ? Math.round((s.paidCount / (s.paidCount + s.abandonedCount)) * 100)
        : 0,
      revenueEarned: Math.round(s.revenueEarned * 100) / 100,
      revenueLost: Math.round(s.revenueLost * 100) / 100,
    }));

    // Sort by most abandoned first (biggest opportunity)
    stats.sort((a, b) => b.abandonedCount - a.abandonedCount);

    const totalRevenueEarned = stats.reduce((sum, s) => sum + s.revenueEarned, 0);
    const totalRevenueLost = stats.reduce((sum, s) => sum + s.revenueLost, 0);

    // Every checkout that started, whatever became of it. The rate is over this
    // denominator, not over paid plus abandoned, and the screen says so: a rate
    // whose denominator is "the ones that already resolved" cannot show a
    // drop-off, and it moves when a shop starts taking cash on delivery.
    const started =
      paidOrderCount + abandonedOrderCount + awaitingPaymentOrderCount + cancelledOrderCount;

    return res.status(200).json({
      success: true,
      shopId,
      totalRevenueEarned: Math.round(totalRevenueEarned * 100) / 100,
      totalRevenueLost: Math.round(totalRevenueLost * 100) / 100,
      overallConversionRate: started > 0 ? Math.round((paidOrderCount / started) * 100) : 0,
      checkoutFunnel: {
        started,
        completed: paidOrderCount,
        abandoned: abandonedOrderCount,
        awaitingPayment: awaitingPaymentOrderCount,
        cancelled: cancelledOrderCount,
        conversionRate: started > 0 ? Math.round((paidOrderCount / started) * 100) : 0,
      },
      products: stats,
    });
  } catch (error) {
    return next(error);
  }
};

// ─── Admin abandonment analytics ─────────────────────────────────────────────
export const getAdminAbandonmentAnalytics = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    // Platform-wide counts (last 30 days)
    const [
      totalPaid,
      totalAbandoned,
      totalAwaitingPayment,
      totalCancelled,
      recentPaid,
      recentAbandoned,
    ] = await Promise.all([
      prisma.orders.count({
        where: { status: 'Paid', isDeleted: false, createdAt: { gte: thirtyDaysAgo } },
      }),
      // Abandoned checkouts are counted whether or not the retention sweep has
      // soft-deleted them (row 451). `isDeleted` records retention, not a
      // correction of history: the seller handler's abandoned read above already
      // keeps that asymmetry (row 271). Filtering it here took a swept row out
      // of the denominator while its checkout still happened, so the rate drifted
      // up for unchanged behaviour as the sweep ran - latent today only because
      // the sweep's window and this one are both 30 days.
      prisma.orders.count({
        where: { status: 'abandoned', createdAt: { gte: thirtyDaysAgo } },
      }),
      // The third bucket (row 410): a checkout that started and has not
      // finished - a session with no money behind it, or cash on delivery
      // waiting at the door. Both were outside "paid plus abandoned", so the
      // funnel's first stage was defined by its last and the rate could not show
      // a drop-off.
      prisma.orders.count({
        where: {
          status: { in: ['pending_payment', 'Pending'] },
          isDeleted: false,
          createdAt: { gte: thirtyDaysAgo },
        },
      }),
      // Cancelled started too, so it is in the denominator (row 410 review).
      prisma.orders.count({
        where: { status: 'Cancelled', isDeleted: false, createdAt: { gte: thirtyDaysAgo } },
      }),
      prisma.orders.count({
        where: { status: 'Paid', isDeleted: false, createdAt: { gte: sevenDaysAgo } },
      }),
      prisma.orders.count({
        where: { status: 'abandoned', createdAt: { gte: sevenDaysAgo } },
      }),
    ]);

    const started = totalPaid + totalAbandoned + totalAwaitingPayment + totalCancelled;

    // Revenue metrics (last 30 days)
    const [earnedRows, lostResult] = await Promise.all([
      // Net of refunds, so findMany plus reduce rather than _sum: the figure is
      // total minus refundedMinor and _sum cannot subtract a per-row column.
      prisma.orders.findMany({
        where: { ...netSaleOrderWhere(), createdAt: { gte: thirtyDaysAgo } },
        select: NET_MONEY_SELECT,
      }),
      // The same set the abandoned count above reads (row 451): money that never
      // arrived does not come back when the retention sweep touches the row.
      prisma.orders.aggregate({
        where: { status: 'abandoned', createdAt: { gte: thirtyDaysAgo } },
        _sum: { total: true },
      }),
    ]);

    const revenueEarned = earnedRows.reduce((sum, order) => sum + revenueOf(order, moneyStateOfStoredRow(order)), 0);
    // Abandoned is money that never arrived, not money given back: unchanged.
    const revenueLost = lostResult._sum.total || 0;

    // Recovery email effectiveness
    const recoveryEmailsSent = await prisma.orders.count({
      // `pendingRecovery` is totalAbandoned minus this figure, so it has to count
      // the same abandoned set the funnel counts (row 451).
      where: {
        status: 'abandoned',
        recoveryEmailSentAt: { not: null },
        createdAt: { gte: thirtyDaysAgo },
      },
    });

    // Top abandoned products platform-wide (last 30 days)
    const abandonedOrderItems = await prisma.order_items.findMany({
      where: {
        order: {
          status: 'abandoned',
          createdAt: { gte: thirtyDaysAgo },
        },
      },
      select: { productId: true, quantity: true, price: true },
    });

    const productAbandonStats: Record<string, { count: number; revenueLost: number }> = {};
    for (const item of abandonedOrderItems) {
      if (!productAbandonStats[item.productId]) {
        productAbandonStats[item.productId] = { count: 0, revenueLost: 0 };
      }
      productAbandonStats[item.productId].count += item.quantity;
      productAbandonStats[item.productId].revenueLost += item.price * item.quantity;
    }

    const topAbandonedProductIds = Object.entries(productAbandonStats)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 10)
      .map(([id]) => id);

    const topProducts = await prisma.products.findMany({
      where: { id: { in: topAbandonedProductIds } },
      select: { id: true, title: true },
    });
    const productTitleById = new Map(topProducts.map((p) => [p.id, p.title]));

    const topAbandonedProducts = topAbandonedProductIds.map((id) => ({
      productId: id,
      productTitle: productTitleById.get(id) || 'Unknown Product',
      abandonedCount: productAbandonStats[id].count,
      revenueLost: Math.round(productAbandonStats[id].revenueLost * 100) / 100,
    }));

    return res.status(200).json({
      success: true,
      period: 'last_30_days',
      funnel: {
        // Every checkout that started: completed, abandoned, awaiting payment
        // and cancelled. The four add up to the first stage, and both rates are
        // over that same denominator (row 410). Abandoned rows are soft-deleted
        // by the lifecycle sweep on a retention timer; none of the abandoned
        // reads here filter on that flag (row 451), so a swept row keeps its
        // place in the denominator and the rate does not move for unchanged
        // behaviour when the sweep's window changes.
        totalCheckoutsStarted: started,
        totalCompleted: totalPaid,
        totalAbandoned,
        totalAwaitingPayment,
        totalCancelled,
        conversionRate: started > 0 ? Math.round((totalPaid / started) * 100) : 0,
        abandonmentRate: started > 0 ? Math.round((totalAbandoned / started) * 100) : 0,
      },
      last7Days: {
        completed: recentPaid,
        abandoned: recentAbandoned,
        conversionRate: recentPaid + recentAbandoned > 0
          ? Math.round((recentPaid / (recentPaid + recentAbandoned)) * 100)
          : 0,
      },
      revenue: {
        earned: Math.round(revenueEarned * 100) / 100,
        lost: Math.round(revenueLost * 100) / 100,
      },
      recovery: {
        emailsSent: recoveryEmailsSent,
        pendingRecovery: totalAbandoned - recoveryEmailsSent,
      },
      topAbandonedProducts,
    });
  } catch (error) {
    return next(error);
  }
};

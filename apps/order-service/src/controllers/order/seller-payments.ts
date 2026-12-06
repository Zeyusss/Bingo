import { NextFunction, Response } from "express";
import prisma from "@packages/libs/prisma";
import { NotFoundError } from "@packages/error-handler";
import { DELIVERY_STATUSES, isDeliveryStatus } from "@packages/utils/delivery-status";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import { orderIdSearchClause, sellerDeliveryWhere } from "../../utils/order-list-filters";
import { isCashOnDelivery } from "../../utils/payment-method";
import { platformFee } from "@packages/utils/platform-fee";

// The seller's payments page: the orders the platform has collected money for,
// with the totals the page reports.
//
// The totals are computed here, not in the browser, because this is the number a
// seller reads as what they earned. The page used to reduce the rows it had been
// given - one page of ten - and call that Total Revenue, and to recompute the
// platform fee from a 0.1 literal the server never sent. A seller with 25 paid
// orders was told their revenue was 10,000 when it was 25,000, and a fee that
// did not have to be the fee they were charged. Both are answered once, here,
// over every order the filter matches.
//
// The set is Paid and the endpoint takes no status: this is money that was
// collected, so a filter that could widen it to pending orders would turn a
// record into a promise. The other filters narrow the list and the totals
// together, because a total that ignores the date range beside it is the same
// mistake in a smaller font.
const COLLECTED_STATUS = "Paid";

export type SellerPaymentsWhere = { where: Record<string, any> } | { error: string };

// The seller order list's filters, over the same rows, so the total agrees with
// the list the seller can page through beside it. tests/unit/seller-payments-
// endpoint.spec.ts compares the two clauses directly: a filter that drifts here
// is a total that silently stops describing the list.
export const buildSellerPaymentsWhere = (
  query: Record<string, any>,
  shopId: string,
): SellerPaymentsWhere => {
  const search = String(query.search ?? "").trim();
  const deliveryStatus = String(query.deliveryStatus ?? "all");
  const dateFrom = String(query.dateFrom ?? "");
  const dateTo = String(query.dateTo ?? "");

  let where: Record<string, any> = {
    shopId,
    // The lifecycle cron soft-deletes abandoned orders; they are not part of the
    // seller's history.
    isDeleted: false,
    status: COLLECTED_STATUS,
  };

  if (search) {
    // The same arms as the order list: an order id prefix, then buyer name and
    // email. The term is escaped before it becomes a pattern, because `contains`
    // on the Mongo connector is a regex and an unescaped "+" or "(" either
    // misses or throws.
    const rx = escapeRegex(search);
    where.OR = [
      ...orderIdSearchClause(search),
      { user: { name: { contains: rx, mode: "insensitive" } } },
      { user: { email: { contains: rx, mode: "insensitive" } } },
    ];
  }

  if (deliveryStatus !== "all" && deliveryStatus) {
    if (!isDeliveryStatus(deliveryStatus)) {
      return {
        error: `Unknown deliveryStatus "${deliveryStatus}". Use one of: ${DELIVERY_STATUSES.join(", ")}, or "all".`,
      };
    }
    where = sellerDeliveryWhere(where, deliveryStatus);
  }

  if (dateFrom && isNaN(new Date(dateFrom).getTime())) {
    return { error: "Invalid dateFrom value" };
  }
  if (dateTo && isNaN(new Date(dateTo).getTime())) {
    return { error: "Invalid dateTo value" };
  }

  if (dateFrom || dateTo) {
    const createdAtFilter: Record<string, Date> = {};
    if (dateFrom) {
      const fromDate = new Date(dateFrom);
      fromDate.setHours(0, 0, 0, 0);
      createdAtFilter.gte = fromDate;
    }
    if (dateTo) {
      const toDate = new Date(dateTo);
      toDate.setHours(23, 59, 59, 999);
      createdAtFilter.lte = toDate;
    }
    where.createdAt = createdAtFilter;
  }

  return { where };
};

// The fee for one order. The rate itself lives in packages/utils/platform-fee,
// the same module the payment intent is charged from, so this endpoint and
// Stripe cannot disagree about it - there is one definition, not two that a test
// has to keep in step.
//
// A cash-on-delivery order carries no fee: nothing is charged online for it and
// no fee is recorded for it anywhere yet (row 15's ledger half owns that), so the
// fee reported is what was actually taken, not what a future model might take.
const platformFeeFor = (order: { total: number; paymentMethod?: string | null }): number =>
  isCashOnDelivery(order.paymentMethod) ? 0 : platformFee(order.total);

const sellerEarningFor = (order: { total: number; paymentMethod?: string | null }): number =>
  order.total - platformFeeFor(order);

// Money is stored as a float, so a sum of floats is rounded once at the end
// rather than printing 21249.999999999996 as an amount.
const round2 = (value: number): number => Math.round(value * 100) / 100;

export const getSellerPayments = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const shop = await prisma.shops.findUnique({
      where: { sellerId: req.seller.id },
    });

    if (!shop) {
      return next(new NotFoundError("Shop not found"));
    }

    const built = buildSellerPaymentsWhere(req.query ?? {}, shop.id);
    if ("error" in built) {
      return res.status(400).json({ message: built.error });
    }
    const { where } = built;

    const page = Math.max(1, parseInt(String(req.query?.page ?? ""), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query?.limit ?? ""), 10) || 10));
    const skip = (page - 1) * limit;

    const sortBy = String(req.query?.sortBy ?? "createdAt");
    const sortOrder = String(req.query?.sortOrder ?? "desc") === "asc" ? "asc" : "desc";
    const orderBy: any = {};
    if (["total", "status", "deliveryStatus"].includes(sortBy)) {
      orderBy[sortBy] = sortOrder;
    } else {
      orderBy.createdAt = sortOrder;
    }

    const [pageOrders, matching] = await Promise.all([
      prisma.orders.findMany({
        where,
        select: {
          id: true,
          total: true,
          paymentMethod: true,
          status: true,
          deliveryStatus: true,
          createdAt: true,
          user: { select: { name: true } },
        },
        orderBy,
        skip,
        take: limit,
      }),
      // Every order the filter matches. Two columns is all the fee needs: it is a
      // function of one order's total and payment method, so it cannot be folded
      // into a single database aggregate - the sum of the per-order floors is not
      // the floor of the sum.
      prisma.orders.findMany({
        where,
        select: { total: true, paymentMethod: true },
      }),
    ]);

    let totalRevenue = 0;
    let platformFeeTotal = 0;
    let sellerEarnings = 0;
    for (const order of matching) {
      totalRevenue += order.total;
      platformFeeTotal += platformFeeFor(order);
      sellerEarnings += sellerEarningFor(order);
    }

    const total = matching.length;
    const totalPages = Math.ceil(total / limit);

    res.status(200).json({
      success: true,
      payments: pageOrders.map((order) => ({
        ...order,
        platformFee: platformFeeFor(order),
        sellerEarning: sellerEarningFor(order),
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
      summary: {
        totalRevenue: round2(totalRevenue),
        platformFeeTotal: round2(platformFeeTotal),
        sellerEarnings: round2(sellerEarnings),
        totalPayments: total,
      },
    });
  } catch (error) {
    return next(error);
  }
};

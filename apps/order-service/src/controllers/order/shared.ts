import { Request } from "express";
import Stripe from "stripe";
import prisma from "@packages/libs/prisma";
import { Prisma } from "@prisma/client";
import { sendEmail } from "@packages/mail";
import { createLogger } from "@packages/libs/logs/structured-logger";

export interface AuthenticatedRequest extends Request {
  user?: any;
}

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2025-06-30.basil",
});

export const logger = createLogger('order-service');

export class OutOfStockError extends Error {
  constructor(public readonly productId: string) {
    super(`Not enough stock for product ${productId}`);
    this.name = "OutOfStockError";
  }
}

// Everything that happens once an order is accepted (paid by card, or placed as
// cash on delivery): update the orders, take stock, record analytics, send the
// confirmation email and the notifications.
// Payment captured but the stock is gone: hand the money straight back. The
// refund call is idempotent per checkout session, so a repeated webhook does
// not refund twice. A failure stays in the logs for manual settling.
export const handlePaidOrderOutOfStock = async (details: {
  productId: string;
  sessionId: string;
  paymentReference: string;
  userId: string;
}) => {
  try {
    const { processRefund } = require("../../utils/processRefund");
    const result = await processRefund({
      id: `out-of-stock-${details.sessionId}`,
      paymentMethod: "Credit Card",
      paymentIntentId: details.paymentReference,
      total: 0,
    });
    // Durable record: the buyer's orders close as cancelled-refunded instead
    // of hanging in pending_payment forever.
    await prisma.orders.updateMany({
      where: { sessionId: details.sessionId, status: "pending_payment" },
      data: {
        status: "Cancelled",
        refundStatus: "refunded",
        paymentIntentId: details.paymentReference,
      },
    });
    logger.info(
      `Payment captured but out of stock, refund issued: product ${details.productId}, session ${details.sessionId}, payment ${details.paymentReference}, user ${details.userId}. ${result.message}`,
    );
  } catch (error: any) {
    // Still leave a durable trace: the refund is owed and findable.
    await prisma.orders
      .updateMany({
        where: { sessionId: details.sessionId, status: "pending_payment" },
        data: {
          refundStatus: "pending",
          paymentIntentId: details.paymentReference,
        },
      })
      .catch(() => {});
    logger.error(
      `Payment captured but out of stock and the refund failed: product ${details.productId}, session ${details.sessionId}, payment ${details.paymentReference}, user ${details.userId}. Settle by hand. ${error?.message}`,
    );
  }
};

// Returns the orders that were completed. An order that was already handled
// is left out, and an empty list means there was nothing to do.
export const completeOrders = async (
  candidateOrders: Array<any>,
  user: { id: string; name: string; email: string },
  orderUpdate: Prisma.ordersUpdateInput,
  paymentMethodLabel: string,
  // The webhook reopens orders the lifecycle cron abandoned mid-payment; every
  // other path claims only orders still waiting for payment.
  claimFromStatuses: string[] = ["pending_payment"],
) => {
  const userId = user.id;
  const name = user.name;
  const email = user.email;

    // One transaction: claim each order and take its stock, or change nothing.
    // Parallel confirms of the same cart can collide in Mongo with a write
    // conflict. That race is transient, so retry: the loser then finds the
    // order already claimed and leaves with nothing, which the caller turns
    // into a 409 instead of a 500.
    const isWriteConflict = (e: any) =>
      e?.code === "P2034" || /WriteConflict|TransientTransactionError/i.test(String(e?.message ?? e));
    let orders: Array<any> = [];
    for (let attempt = 0; ; attempt++) {
      try {
        orders = await prisma.$transaction(async (tx) => {
        const done: Array<any> = [];

      // Coupons are counted once, here at the claim, so a repeated webhook or
      // a double click never burns an extra use.
      const couponCodes = [
        ...new Set(
          candidateOrders
            .map((order) => order.couponCode)
            .filter((code): code is string => Boolean(code)),
        ),
      ];
      const couponIdByCode = new Map<string, string>();
      for (const code of couponCodes) {
        const row = await prisma.discount_codes.findUnique({
          where: { discountCode: code },
          select: { id: true },
        });
        if (row) couponIdByCode.set(code, row.id);
      }

      for (const order of candidateOrders) {
        // Only an order that is still waiting for payment can be claimed, so a
        // repeated webhook or a double click does not take stock twice.
        const claim = await tx.orders.updateMany({
          where: { id: order.id, status: { in: claimFromStatuses } },
          data: orderUpdate as Prisma.ordersUpdateManyMutationInput,
        });
        if (claim.count === 0) {
          logger.info(`Order ${order.id} was already handled, skipping`);
          continue;
        }

        if (order.couponCode && couponIdByCode.get(order.couponCode)) {
          const couponId = couponIdByCode.get(order.couponCode) as string;
          // Compare-and-set on the count read inside this transaction: the
          // cap was checked at session creation, but two checkouts can pass
          // that check together. Only one of them may take the last
          // redemption - the increment itself enforces the cap, so a lost
          // race cannot push the code past maxUses.
          const coupon = await tx.discount_codes.findUnique({
            where: { id: couponId },
            select: { usedCount: true, maxUses: true, perUserLimit: true },
          });
          const capReached =
            coupon?.maxUses != null && (coupon?.usedCount ?? 0) >= coupon.maxUses;
          let counted = false;
          if (coupon && !capReached) {
            const redeemed = await tx.discount_codes.updateMany({
              where: { id: couponId, usedCount: coupon.usedCount },
              data: { usedCount: { increment: 1 } },
            });
            counted = redeemed.count === 1;
          }
          if (counted && coupon?.perUserLimit != null) {
            // Per-user re-check inside the claim transaction: the check at
            // session creation is advisory. Concurrent checkouts with the
            // same code serialize on the coupon document write above, so the
            // loser of that race retries and sees this redemption committed.
            const mine = await tx.coupon_redemptions.count({
              where: { couponId, userId },
            });
            if (mine >= coupon.perUserLimit) {
              counted = false;
              // Hand the global use straight back; this redemption never happened.
              await tx.discount_codes.updateMany({
                where: { id: couponId, usedCount: { gt: 0 } },
                data: { usedCount: { decrement: 1 } },
              });
              logger.error(`Coupon ${order.couponCode} hit its per-user limit between checkout and payment (order ${order.id}, user ${userId}); the discount was honored but not counted. Reconcile manually.`);
            }
          }
          if (counted) {
            await tx.coupon_redemptions.create({
              data: { couponId, userId, orderId: order.id },
            });
          } else if (coupon?.perUserLimit == null || capReached) {
            // The order still completes: the buyer already paid the discounted
            // price and cannot be un-charged here. Flag it instead of quietly
            // recording past the cap.
            logger.error(`Coupon ${order.couponCode} hit its usage cap between checkout and payment (order ${order.id}); the discount was honored but not counted. Reconcile manually.`);
          }
        }

        for (const item of order.items) {
          // The checkout session reserved this stock when it was created, so
          // completing the order converts the reservation into the sale and
          // leaves available stock alone. An order whose session predates
          // reservations (or whose reservation already lapsed) falls back to
          // taking available stock directly, and only while enough is left.
          const converted = await tx.products.updateMany({
            where: {
              id: item.productId,
              reservedStock: { gte: item.quantity },
            },
            data: {
              reservedStock: { decrement: item.quantity },
              totalSales: { increment: item.quantity },
            },
          });
          if (converted.count === 0) {
            const taken = await tx.products.updateMany({
              where: { id: item.productId, stock: { gte: item.quantity } },
              data: {
                stock: { decrement: item.quantity },
                totalSales: { increment: item.quantity },
              },
            });
            if (taken.count === 0) {
              throw new OutOfStockError(item.productId);
            }
          }
        }

        logger.info(`Order marked as paid: ${order.id} for shop: ${order.shopId}`);
        done.push(order);
      }

        // Bought items leave the cart in the same transaction, so a completed
        // checkout never leaves the products it just bought sitting in the
        // buyer's cart.
        const boughtProductIds = [
          ...new Set(
            done.flatMap((order) =>
              (order.items ?? []).map((item: any) => item.productId as string),
            ),
          ),
        ];
        if (boughtProductIds.length > 0) {
          await tx.cart_items.deleteMany({
            where: { userId, productId: { in: boughtProductIds } },
          });
        }

        return done;
        });
        break;
      } catch (e) {
        if (e instanceof OutOfStockError) throw e;
        if (!isWriteConflict(e) || attempt === 2) throw e;
      }
    }

    if (orders.length === 0) return [];

    // Analytics are best effort. A failure here must not undo a placed order.
    for (const order of orders) {
      for (const item of order.items) {
        const { productId, quantity } = item;
        try {
          await prisma.productAnalytics.upsert({
            where: { productId },
            create: {
              productId,
              shopId: order.shopId,
              purchases: quantity,
              lastViewedAt: new Date(),
            },
            update: {
              purchases: { increment: quantity },
            },
          });

          const existingAnalytics = await prisma.userAnalytics.findUnique({
            where: { userId },
          });
          const newAction = {
            productId,
            shopId: order.shopId,
            action: "purchase",
            timeStamp: Date.now(),
          };
          const currentActions = Array.isArray(existingAnalytics?.actions)
            ? (existingAnalytics.actions as Prisma.JsonArray)
            : [];

          if (existingAnalytics) {
            await prisma.userAnalytics.update({
              where: { userId },
              data: {
                lastVisited: new Date(),
                actions: [...currentActions, newAction],
              },
            });
          } else {
            await prisma.userAnalytics.create({
              data: {
                userId,
                lastVisited: new Date(),
                actions: [newAction],
              },
            });
          }
        } catch (analyticsError) {
          logger.error(`Analytics failed for order ${order.id}: ${analyticsError}`);
        }
      }
    }

    const orderId = orders[0].id;
    const orderDate = new Date().toLocaleDateString();
    const paymentMethod = paymentMethodLabel;

    let shippingAddress = "N/A";
    const firstSnapshot = orders[0].shippingAddressSnapshot as any;
    if (firstSnapshot) {
      shippingAddress = `${firstSnapshot.name}, ${firstSnapshot.street}, ${firstSnapshot.city}, ${firstSnapshot.country}, ${firstSnapshot.zip}`;
    }

    const couponCode = orders[0].couponCode || null;
    const discountAmount = orders.reduce((sum, o) => sum + (o.discountAmount || 0), 0);
    const shippingFee = 0;
    const subtotal = orders.reduce((sum, o) => sum + o.total, 0) + discountAmount;
    const total = subtotal - discountAmount + shippingFee;

    const productIds = orders.flatMap((o) => o.items.map((i) => i.productId));
    const products = await prisma.products.findMany({
      where: { id: { in: productIds } },
      select: { id: true, title: true },
    });
    const productTitleById = new Map(products.map((p) => [p.id, p.title]));

    const orderItemsForEmail = orders.flatMap((o) =>
      o.items.map((item) => ({
        title: productTitleById.get(item.productId) || "Product",
        quantity: item.quantity,
        price: item.price,
        selectedOptions: item.selectedOptions || {},
      }))
    );

    const orderTrackingUrl = `${process.env.USER_UI_URL || 'http://localhost:3000'}/order/${orderId}`;

    // sendEmail swallows delivery failures and answers false; a paid buyer
    // whose confirmation never left must not vanish silently.
    const confirmationSent = await sendEmail(
      email,
      "Your Bingo Order Confirmation",
      "order-confirmation",
      {
        name,
        orderId,
        orderDate,
        paymentMethod,
        shippingAddress,
        couponCode,
        subtotal,
        discountAmount,
        shippingFee,
        total,
        orderItems: orderItemsForEmail,
        orderTrackingUrl,
      }
    );
    if (!confirmationSent) {
      logger.error(`Order confirmation email was not delivered for order ${orderId} (${email}). The order is paid and complete; resend manually.`);
    }

    const shopIds = [...new Set(orders.map((o) => o.shopId))];

    const sellerShops = await prisma.shops.findMany({
      where: { id: { in: shopIds } },
      select: {
        id: true,
        sellerId: true,
        name: true,
      },
    });

    try {
      for (const shop of sellerShops) {
        const shopOrder = orders.find((o) => o.shopId === shop.id);
        const firstItem = shopOrder?.items[0];
        const productTitle = (firstItem && productTitleById.get(firstItem.productId)) || "new item";
        const shopOrderId = shopOrder?.id || orderId;

        await prisma.notifications.create({
          data: {
            title: "New Order Received",
            message: `A customer just ordered ${productTitle} from your shop.`,
            creatorId: userId,
            receiverId: shop.sellerId,
            redirect_link: `/order/${shopOrderId}`,
          },
        });
      }

      const adminUser = await prisma.users.findFirst({
        where: { role: "admin" },
        select: { id: true }
      });

      if (adminUser) {
        await prisma.notifications.create({
          data: {
            title: "Platform Order Alert",
            message: `A new order was placed by ${name}`,
            creatorId: userId,
            receiverId: adminUser.id,
            redirect_link: `/dashboard/orders`,
          },
        });
      }

      await prisma.notifications.create({
        data: {
          title: "Order Placed Successfully",
          message: `Your order has been placed successfully and is being processed. Order ID: ${orderId}`,
          creatorId: adminUser?.id || userId,
          receiverId: userId,
          redirect_link: `/order/${orderId}`,
        },
      });
    } catch (notificationError) {
      console.error("Error creating notifications:", notificationError);
    }


    return orders;
};

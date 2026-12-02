import { Request } from "express";
import Stripe from "stripe";
import prisma from "@packages/libs/prisma";
import { Prisma } from "@prisma/client";
import { sendEmail } from "@packages/mail";
import { createLogger } from "@packages/utils/logs/structured-logger";

export interface AuthenticatedRequest extends Request {
  user?: any;
}

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2025-06-30.basil",
});

export const logger = createLogger('order-service');

// Everything that happens once an order is accepted (paid by card, or placed as
// cash on delivery): update the orders, take stock, record analytics, send the
// confirmation email and the notifications.
export const completeOrders = async (
  orders: Array<any>,
  user: { id: string; name: string; email: string },
  orderUpdate: Prisma.ordersUpdateInput,
  paymentMethodLabel: string,
) => {
  const userId = user.id;
  const name = user.name;
  const email = user.email;

    for (const order of orders) {
      await prisma.orders.update({
        where: { id: order.id },
        data: orderUpdate,
      });

      logger.info(`Order marked as paid: ${order.id} for shop: ${order.shopId}`);

      for (const item of order.items) {
        const { productId, quantity } = item;

        await prisma.products.update({
          where: { id: productId },
          data: {
            stock: { decrement: quantity },
            totalSales: { increment: quantity },
          },
        });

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

    await sendEmail(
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

};

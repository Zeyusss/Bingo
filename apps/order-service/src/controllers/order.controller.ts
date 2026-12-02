import { NextFunction, Request, Response } from "express";
import crypto from "crypto";
import Stripe from "stripe";
import redis from "@packages/libs/redis";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { sendApiError } from "@packages/error-handler/send-api-error";
import prisma from "@packages/libs/prisma";
import { Prisma } from "@prisma/client";
import { sendEmail } from "../utils/send-email";
import { buildWhatsAppUrl } from "@packages/utils/whatsapp";
import { createLogger } from "@packages/utils/logs/structured-logger";
import {
  resolveCartFromDb,
  serializeCartForSessionCompare,
} from "../utils/resolve-cart-pricing";
import { resolveCouponFromDb } from "../utils/resolve-coupon";

interface AuthenticatedRequest extends Request {
  user?: any;
}

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2025-06-30.basil",
});


const logger = createLogger('order-service');

// create payment intent
export const createPaymentIntent = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    // TODO: [PAYMOB MIGRATION] - When replacing Stripe with Paymob, redesign this to support
    // multi-seller checkout: split payment per seller based on their items in the cart session.
    // sellerStripeAccountId is now validated against session.sellers (see validation below),
    // but this single-seller-per-intent model will need rethinking for multi-seller carts.
    const { amount, sellerStripeAccountId, sessionId } = req.body;

    if (!sessionId) {
      return sendApiError(res, 400, "Session ID is required.");
    }

    if (!sellerStripeAccountId) {
      return sendApiError(res, 400, "Seller has not completed Stripe Connect onboarding yet.");
    }

    const sessionKey = `payment-session:${sessionId}`;
    const sessionData = await redis.get(sessionKey);
    if (!sessionData) {
      return sendApiError(res, 404, "Session not found or expired.");
    }

    const session = JSON.parse(sessionData);
    if (session.userId !== req.user.id) {
      return sendApiError(res, 403, "Forbidden");
    }

    const validSeller = session.sellers?.find(
      (s: any) => s.stripeAccountId === sellerStripeAccountId
    );
    if (!validSeller) {
      return sendApiError(
        res,
        403,
        "Invalid seller payment destination for this session."
      );
    }

    const expectedTotal = session.totalAmount;
    if (
      typeof amount !== "number" ||
      Math.abs(amount - expectedTotal) > 0.01
    ) {
      return res.status(400).json({
        error: "Payment amount does not match checkout session.",
      });
    }

    const minimumAmount = 50;
    if (expectedTotal < minimumAmount) {
      return res.status(400).json({
        error: `Minimum order amount is ${minimumAmount} EGP. Current amount: ${expectedTotal} EGP`,
      });
    }

    const customerAmount = Math.round(expectedTotal * 100);
    const platformFee = Math.floor(customerAmount * 0.1);

    const paymentIntent = await stripe.paymentIntents.create({
      amount: customerAmount,
      currency: "EGP",
      payment_method_types: ["card"],
      application_fee_amount: platformFee,
      transfer_data: {
        destination: sellerStripeAccountId,
      },
      metadata: {
        sessionId,
        userId: req.user.id,
      },
    });

    res.send({
      clientSecret: paymentIntent.client_secret,
    });
  } catch (error) {
    return next(error);
  }
};

// create payment session
export const createPaymentSession = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const { cart, selectedAddressId, coupon } = req.body;
    const userId = req.user.id;
    if (!cart || !Array.isArray(cart) || cart.length === 0) {
      return next(new ValidationError("Cart is empty or invalid."));
    }

    const { cart: resolvedCart, subtotal } = await resolveCartFromDb(
      cart.map((item: any) => ({
        id: item.id,
        quantity: item.quantity,
        selectedOptions: item.selectedOptions,
        personalizationData: item.personalizationData,
      })),
    );

    const couponCode =
      typeof coupon?.code === "string" ? coupon.code.trim() : "";
    const clientDiscountAmount = Number(coupon?.discountAmount ?? 0);
    const clientDiscountPercent = Number(coupon?.discountPercent ?? 0);
    const clientDiscountedProductId =
      (typeof coupon?.discountedProductId === "string" &&
        coupon.discountedProductId.trim()) ||
      (typeof coupon?.discountProductId === "string" &&
        coupon.discountProductId.trim()) ||
      "";
    const bodyDiscountAmount =
      req.body.discountAmount != null ? Number(req.body.discountAmount) : 0;

    const hasDiscountWithoutCode =
      !couponCode &&
      (clientDiscountAmount !== 0 ||
        clientDiscountPercent !== 0 ||
        Boolean(clientDiscountedProductId) ||
        bodyDiscountAmount !== 0);

    if (hasDiscountWithoutCode) {
      return res.status(400).json({
        success: false,
        message: "Coupon code is required when applying a discount.",
      });
    }

    let validatedCoupon = null;
    if (couponCode) {
      validatedCoupon = await resolveCouponFromDb(couponCode, resolvedCart);
    }

    const normailizedCart = serializeCartForSessionCompare(resolvedCart);

    // One active session per user. We keep a pointer key per user so we don't
    // have to scan every payment-session key in Redis.
    const userSessionKey = `payment-session-user:${userId}`;
    const existingSessionId = await redis.get(userSessionKey);
    if (existingSessionId) {
      const existingKey = `payment-session:${existingSessionId}`;
      const data = await redis.get(existingKey);
      if (data) {
        const session = JSON.parse(data);
        if (
          session.userId === userId &&
          serializeCartForSessionCompare(session.cart) === normailizedCart
        ) {
          return res.status(200).json({ sessionId: existingSessionId });
        }
        await redis.del(existingKey);
      }
      await redis.del(userSessionKey);
    }
    const uniqueShopIds = [...new Set(resolvedCart.map((item) => item.shopId))];
    const shops = await prisma.shops.findMany({
      where: {
        id: { in: uniqueShopIds },
      },
      select: {
        id: true,
        sellerId: true,
        sellers: {
          select: {
            stripeId: true,
          },
        },
      },
    });

    const sellerData = shops.map((shop: any) => ({
      shopId: shop.id,
      sellerId: shop.sellerId,
      stripeAccountId: shop?.sellers?.stripeId,
    }));
    const totalAmount = validatedCoupon
      ? Math.max(
          0,
          Math.round((subtotal - validatedCoupon.discountAmount) * 100) / 100,
        )
      : subtotal;
    const sessionId = crypto.randomUUID();
    const sessionData = {
      userId,
      cart: resolvedCart,
      sellers: sellerData,
      totalAmount,
      shippingAddressId: selectedAddressId || null,
      coupon: validatedCoupon,
    };

    await redis.setex(
      `payment-session:${sessionId}`,
      600,
      JSON.stringify(sessionData)
    );
    await redis.setex(userSessionKey, 600, sessionId);

    // Create pending_payment orders now (one per shop), so the webhook
    // only needs to update status — never silently drops a paid order
    // due to Redis session expiry.
    const cartByShop = resolvedCart.reduce((acc: Record<string, typeof resolvedCart>, item) => {
      if (!acc[item.shopId]) acc[item.shopId] = [];
      acc[item.shopId].push(item);
      return acc;
    }, {});

    let shippingAddressSnapshot: any = null;
    if (selectedAddressId) {
      try {
        const addressRecord = await prisma.address.findUnique({
          where: { id: selectedAddressId },
        });
        if (addressRecord) {
          shippingAddressSnapshot = {
            name: addressRecord.name,
            phone: addressRecord.phone,
            street: addressRecord.street,
            city: addressRecord.city,
            zip: addressRecord.zip,
            country: addressRecord.country,
            label: addressRecord.label,
          };
        }
      } catch (error) {
        console.error("Failed to fetch address for snapshot:", error);
      }
    }

    for (const shopId in cartByShop) {
      const shopItems = cartByShop[shopId];

      let orderTotal = shopItems.reduce(
        (sum, p) => sum + p.quantity * p.sale_price,
        0
      );
      if (
        validatedCoupon &&
        validatedCoupon.discountedProductId &&
        shopItems.some((item) => item.id === validatedCoupon.discountedProductId)
      ) {
        orderTotal = Math.max(0, orderTotal - (validatedCoupon.discountAmount || 0));
      }

      await prisma.orders.create({
        data: {
          userId,
          shopId,
          total: orderTotal,
          status: "pending_payment",
          sessionId,
          deliveryStatus: "Ordered",
          shippingAddressId: selectedAddressId || null,
          shippingAddressSnapshot,
          couponCode: validatedCoupon?.code || null,
          discountAmount: validatedCoupon?.discountAmount || 0,
          items: {
            create: shopItems.map((item) => ({
              productId: item.id,
              quantity: item.quantity,
              price: item.sale_price,
              selectedOptions: item.selectedOptions as Prisma.InputJsonValue,
              personalizationData: item.personalizationData || null,
            })),
          },
        },
      });
    }

    return res.status(201).json({ sessionId });
  } catch (error) {
    return next(error);
  }
};

// verifying payment session
export const verifyingPaymentSession = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const sessionId = req.query.sessionId as string;
    if (!sessionId) {
      return sendApiError(res, 400, "Session ID is required.");
    }
    const sessionKey = `payment-session:${sessionId}`;
    const sessionData = await redis.get(sessionKey);
    if (!sessionData) {
      return sendApiError(res, 404, "Session not found or expired.");
    }

    const session = JSON.parse(sessionData);
    if (session.userId !== (req as any).user?.id) {
      return sendApiError(res, 403, "Forbidden");
    }

    return res.status(200).json({
      success: true,
      session,
    });
  } catch (error) {
    return next(error);
  }
};

// Everything that happens once an order is accepted (paid by card, or placed as
// cash on delivery): update the orders, take stock, record analytics, send the
// confirmation email and the notifications.
const completeOrders = async (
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

// A wa.me link for an order. A seller gets a link to message the customer, a
// customer gets a link to message the shop. Nothing is sent by the server.
export const getOrderWhatsAppLink = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = req.params.orderId;
    if (!/^[0-9a-fA-F]{24}$/.test(orderId)) {
      return next(new NotFoundError("Invalid order ID format"));
    }

    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        shop: {
          select: { id: true, name: true, sellerId: true, sellers: { select: { phone_number: true } } },
        },
      },
    });
    if (!order) {
      return next(new NotFoundError("Order not found!"));
    }

    const isSellerOfOrder = req.role === "seller" && order.shop.sellerId === req.seller?.id;
    const isCustomer = req.role === "user" && order.userId === req.user?.id;
    if (!isSellerOfOrder && !isCustomer) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const products = await prisma.products.findMany({
      where: { id: { in: order.items.map((i) => i.productId) } },
      select: { id: true, title: true },
    });
    const titleById = new Map(products.map((p) => [p.id, p.title]));
    const itemLines = order.items
      .map((i) => `- ${titleById.get(i.productId) || "Item"} x${i.quantity}`)
      .join("\n");
    const snapshot = order.shippingAddressSnapshot as any;
    const addressLine = snapshot
      ? [snapshot.name, snapshot.street, snapshot.city].filter(Boolean).join(", ")
      : "";
    const payment = order.paymentMethod === "Cash on Delivery" ? "Cash on delivery" : "Paid by card";

    let phone: string | null | undefined;
    let text: string;
    if (isSellerOfOrder) {
      phone = snapshot?.phone;
      text = `Hi ${snapshot?.name || ""}, this is ${order.shop.name} about your order ${order.id}.\n${itemLines}\nTotal: ${order.total} EGP (${payment}).\nWe are preparing it now.`;
    } else {
      phone = order.shop.sellers?.phone_number;
      text = `Hi ${order.shop.name}, I just placed order ${order.id}.\n${itemLines}\nTotal: ${order.total} EGP (${payment}).${addressLine ? `\nDelivery to: ${addressLine}` : ""}`;
    }

    const url = phone ? buildWhatsAppUrl(phone, text) : null;
    if (!url) {
      return res.status(200).json({ success: true, url: null, message: "No valid phone number on file." });
    }
    return res.status(200).json({ success: true, url });
  } catch (error) {
    return next(error);
  }
};

// place an order as cash on delivery (no card payment)
export const confirmCashOnDelivery = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (process.env.ENABLE_COD === "false") {
      return sendApiError(res, 403, "Cash on delivery is not available.");
    }

    const { sessionId } = req.body;
    if (!sessionId || typeof sessionId !== "string") {
      return sendApiError(res, 400, "Session ID is required.");
    }

    const sessionData = await redis.get(`payment-session:${sessionId}`);
    if (!sessionData) {
      return sendApiError(res, 404, "Session not found or expired.");
    }
    const session = JSON.parse(sessionData);
    if (session.userId !== req.user.id) {
      return sendApiError(res, 403, "Forbidden");
    }
    if (!session.shippingAddressId) {
      return sendApiError(res, 400, "A delivery address is required.");
    }

    const orders = await prisma.orders.findMany({
      where: { sessionId, userId: req.user.id, status: "pending_payment" },
      include: { items: true },
    });
    if (orders.length === 0) {
      return sendApiError(res, 404, "No pending order found for this session.");
    }

    // make sure there is enough stock before we take it
    for (const order of orders) {
      for (const item of order.items) {
        const product = await prisma.products.findUnique({
          where: { id: item.productId },
          select: { stock: true, title: true },
        });
        if (!product || product.stock < item.quantity) {
          return sendApiError(
            res,
            409,
            `Not enough stock for ${product?.title || "one of the items"}.`
          );
        }
      }
    }

    await completeOrders(
      orders,
      req.user,
      { status: "Pending", paymentMethod: "Cash on Delivery" },
      "Cash on Delivery",
    );

    await redis.del(`payment-session:${sessionId}`);
    await redis.del(`payment-session-user:${req.user.id}`);

    return res.status(201).json({
      success: true,
      orderId: orders[0].id,
      orderIds: orders.map((o) => o.id),
    });
  } catch (error) {
    return next(error);
  }
};

// create order
export const createOrder = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const stripeSignature = req.headers["stripe-signature"];
    if (!stripeSignature) {
      return res.status(400).send("Missing Stripe signature");
    }

    const rowBody = (req as any).rawBody;

    let event;
    try {
      event = stripe.webhooks.constructEvent(
        rowBody,
        stripeSignature,
        process.env.STRIPE_WEBHOOK_SECRET!
      );
    } catch (error: any) {
      console.error("Webhook signature verification failed.", error.message);
      return res.status(400).send("Webhook Error: invalid signature");
    }

    const alreadyProcessed = await redis.get(`stripe-event:${event.id}`);
    if (alreadyProcessed) {
      return res.status(200).json({ received: true });
    }

    if (event.type === "payment_intent.succeeded") {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      const sessionId = paymentIntent.metadata.sessionId;
      const userId = paymentIntent.metadata.userId;

      const orders = await prisma.orders.findMany({
        where: { sessionId, status: "pending_payment" },
        include: { items: true },
      });

      if (orders.length === 0) {
        logger.error(`No pending_payment orders found for session ${sessionId} (paymentIntent ${paymentIntent.id}). Possible duplicate webhook or data issue.`);
        await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
        return res.status(200).json({ received: true });
      }

      const user = await prisma.users.findUnique({ where: { id: userId } });
      if (!user) {
        logger.error(`User ${userId} not found while processing paid order for session ${sessionId}`);
        await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
        return res.status(200).json({ received: true });
      }

      await completeOrders(
        orders,
        user,
        { status: "Paid", paymentIntentId: paymentIntent.id },
        "Credit Card",
      );

      await redis.del(`payment-session:${sessionId}`);
      if (userId) {
        await redis.del(`payment-session-user:${userId}`);
      }
      await redis.set(`stripe-event:${event.id}`, 'processed', 'EX', 86400);
      return res.status(200).json({ received: true });
    }

    return res.status(200).json({ received: true });
  } catch (error) {

    return next(error);
  }
};

// get sellers orders
export const getSellerOrders = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const shop = await prisma.shops.findUnique({
      where: {
        sellerId: req.seller.id,
      },
    });

    if (!shop) {
      return next(new NotFoundError("Shop not found"));
    }


    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 10));
    const search = (req.query.search as string || "").trim();
    const status = req.query.status as string || "all";
    const deliveryStatus = req.query.deliveryStatus as string || "all";
    const sortBy = req.query.sortBy as string || "createdAt";
    const sortOrder = req.query.sortOrder as string || "desc";
    const dateFrom = req.query.dateFrom as string || "";
    const dateTo = req.query.dateTo as string || "";

    const skip = (page - 1) * limit;


    const whereClause: any = {
      shopId: shop.id,
    };

    if (search) {
      const searchConditions: any[] = [];
      
     
      if (search.length >= 6 && /^[0-9a-fA-F]+$/.test(search)) {
        try {
          if (search.length <= 24) {
            searchConditions.push({
              id: {
                contains: search,
                mode: 'insensitive'
              }
            });
          }
        } catch (error) {
          console.error('Hex search filter error:', error);
        }
      }
      
      searchConditions.push(
        {
          user: {
            name: {
              contains: search,
              mode: 'insensitive'
            }
          }
        },
        {
          user: {
            email: {
              contains: search,
              mode: 'insensitive'
            }
          }
        }
      );
      
      if (searchConditions.length > 0) {
        whereClause.OR = searchConditions;
      }
    }

    if (status !== "all" && status) {
      const validStatuses = ["Paid", "Pending", "Cancelled"];
      if (validStatuses.includes(status)) {
        whereClause.status = status;
      }
    }

    if (deliveryStatus !== "all" && deliveryStatus) {
      const validDeliveryStatuses = ["Processing", "Packed", "Shipped", "Out for Delivery", "Delivered"];
      if (validDeliveryStatuses.includes(deliveryStatus)) {
        whereClause.deliveryStatus = deliveryStatus;
      }
    }

    if (dateFrom && isNaN(new Date(dateFrom).getTime())) {
      return res.status(400).json({ message: "Invalid dateFrom value" });
    }
    if (dateTo && isNaN(new Date(dateTo).getTime())) {
      return res.status(400).json({ message: "Invalid dateTo value" });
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

      whereClause.createdAt = createdAtFilter;
    }

    const orderBy: any = {};
    const validSortBy = ["createdAt", "total", "status", "deliveryStatus"];
    const validSortOrder = ["asc", "desc"];
    
    const safeSortBy = validSortBy.includes(sortBy) ? sortBy : "createdAt";
    const safeSortOrder = validSortOrder.includes(sortOrder) ? sortOrder : "desc";
    
    if (safeSortBy === "total") {
      orderBy.total = safeSortOrder;
    } else if (safeSortBy === "status") {
      orderBy.status = safeSortOrder;
    } else if (safeSortBy === "deliveryStatus") {
      orderBy.deliveryStatus = safeSortOrder;
    } else {
      orderBy.createdAt = safeSortOrder;
    }

    const [orders, total] = await Promise.all([
      prisma.orders.findMany({
        where: whereClause,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              avatar: {
                select: {
                  url: true
                }
              },
            },
          },
          items: {
            select: {
              id: true,
              productId: true,
              quantity: true,
              price: true,
              selectedOptions: true,
              personalizationData: true,
            },
          },
        },
        orderBy,
        skip,
        take: limit,
      }),
      prisma.orders.count({
        where: whereClause,
      }),
    ]);

    const totalPages = Math.ceil(total / limit);
    const hasNext = page < totalPages;
    const hasPrev = page > 1;

    res.status(200).json({
      success: true,
      orders,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext,
        hasPrev,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// get order details
export const getOrderDetails = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = req.params.id;
    
    
    const isValidObjectId = /^[0-9a-fA-F]{24}$/.test(orderId);
    
    if (!isValidObjectId) {
      return next(new NotFoundError("Invalid order ID format. Expected MongoDB ObjectId (24 characters)."));
    }
    
    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      include: {
        user: { select: { id: true, name: true, email: true, avatar: true } },
        items: true,
      },
    });
    if (!order) {
      return next(new NotFoundError("Order not found with this id!"));
    }

    if (req.role === "seller") {
      const shop = await prisma.shops.findUnique({
        where: { sellerId: req.seller.id },
        select: { id: true },
      });
      if (!shop || order.shopId !== shop.id) {
        return res.status(403).json({ message: "Forbidden" });
      }
    } else if (req.role === "user") {
      if (order.userId !== req.user?.id) {
        return res.status(403).json({ message: "Forbidden" });
      }
    } else if (req.role !== "admin") {
      return res.status(403).json({ message: "Forbidden" });
    }

    const [shippingAddress, coupon] = await Promise.all([
      order.shippingAddressId
        ? prisma.address.findUnique({ where: { id: order.shippingAddressId } })
        : Promise.resolve(null),
      order.couponCode
        ? prisma.discount_codes.findUnique({
            where: { discountCode: order.couponCode },
          })
        : Promise.resolve(null),
    ]);

    const finalShippingAddress =
      shippingAddress || order.shippingAddressSnapshot;

    const productIds = order.items.map((item: any) => item.productId);
    const products =
      productIds.length > 0
        ? await prisma.products.findMany({
            where: { id: { in: productIds } },
            select: { id: true, title: true, images: true },
          })
        : [];
    const productMap = new Map(products.map((p: any) => [p.id, p]));
    const items = order.items.map((item: any) => ({
      ...item,
      selectedOptions: item.selectedOptions,
      product: productMap.get(item.productId) || null,
    }));

    res.status(200).json({
      success: true,
      order: {
        ...order,
        items,
        shippingAddress: finalShippingAddress,
        couponCode: coupon,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// update order status
export const updateDeliveryStatus = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { orderId } = req.params;
    const { deliveryStatus } = req.body;

    if (!orderId || !deliveryStatus) {
      return sendApiError(res, 400, "Missing order ID or delivery status.");
    }

    const isValidObjectId = /^[0-9a-fA-F]{24}$/.test(orderId);

    if (!isValidObjectId) {
      return next(new NotFoundError("Invalid order ID format"));
    }
    const allowedStatuses = [
      "Ordered",
      "Packed",
      "Shipped",
      "Out for Delivery",
      "Delivered",
    ];
    if (!allowedStatuses.includes(deliveryStatus)) {
      return next(new ValidationError("Invalid delivery status."));
    }

    const shop = await prisma.shops.findUnique({
      where: { sellerId: req.seller.id },
      select: { id: true },
    });

    if (!shop) {
      return next(new NotFoundError("Shop not found"));
    }

    const existingOrder = await prisma.orders.findFirst({
      where: {
        id: orderId,
        shopId: shop.id,
      },
    });

    if (!existingOrder) {
      const orderExists = await prisma.orders.findUnique({
        where: { id: orderId },
        select: { id: true },
      });
      if (orderExists) {
        return res.status(403).json({ message: "Forbidden" });
      }
      return next(new NotFoundError("Order not found!"));
    }

    // A cash on delivery order counts as paid once it has been delivered.
    const isCodDelivered =
      deliveryStatus === "Delivered" &&
      existingOrder.paymentMethod === "Cash on Delivery" &&
      existingOrder.status === "Pending";

    const updatedOrder = await prisma.orders.update({
      where: { id: orderId },
      data: {
        deliveryStatus,
        ...(isCodDelivered ? { status: "Paid" } : {}),
        updatedAt: new Date(),
      },
    });

    return res.status(200).json({
      success: true,
      message: "Delivery status updated successfully.",
      order: updatedOrder,
    });
  } catch (error) {
    return next(error);
  }
};

// verify coupon code

export const verifyCouponCode = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { couponCode, cart } = req.body;

    if (!couponCode || !cart || cart.length === 0) {
      return next(new ValidationError("Coupon code and cart are required!"));
    }

    const { cart: resolvedCart } = await resolveCartFromDb(
      cart.map((item: any) => ({
        id: item.id,
        quantity: item.quantity,
        selectedOptions: item.selectedOptions,
        personalizationData: item.personalizationData,
      })),
    );

    try {
      const validated = await resolveCouponFromDb(couponCode, resolvedCart);
      return res.status(200).json({
        valid: true,
        discount: validated.discount,
        discountAmount: validated.discountAmount.toFixed(2),
        discountedProductId: validated.discountedProductId,
        discountType: validated.discountType,
        message: "Discount applied to 1 eligible product",
      });
    } catch (err) {
      if (err instanceof ValidationError) {
        return res.status(200).json({
          valid: false,
          discount: 0,
          discountAmount: 0,
          message: err.message,
        });
      }
      throw err;
    }
  } catch (error) {
    return next(error);
  }
};

// get user orders
export const getUserOrders = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orders = await prisma.orders.findMany({
      where: {
        userId: req.user.id,
      },
      include: {
        items: true,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    res.status(200).json({
      success: true,
      orders: orders.map((order) => ({
        ...order,
        shippingAddress: order.shippingAddressSnapshot,
      })),
    });
  } catch (error) {
    return next(error);
  }
};

// get recent orders
export const getRecentOrders = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orders = await prisma.orders.findMany({
      orderBy: { createdAt: "desc" },
      take: 10,
      include: {
        user: {
          select: { id: true, name: true, email: true },
        },
        items: {
          take: 1, 
          select: {
            id: true,
            productId: true,
            quantity: true,
            price: true,
          },
        },
      },
    });


    const productIds = orders
      .filter((order) => order.items.length > 0)
      .map((order) => order.items[0].productId);

    const products = await prisma.products.findMany({
      where: { id: { in: productIds } },
      select: { id: true, title: true, slug: true },
    });

    const productMap = new Map(products.map((p) => [p.id, p]));

    const ordersWithProducts = orders.map((order) => ({
      ...order,
      items: order.items.map((item, index) =>
        index === 0 ? { ...item, product: productMap.get(item.productId) ?? null } : item
      ),
    }));

    res.json({ success: true, orders: ordersWithProducts });
  } catch (error) {
    return next(error);
  }
};

// get admin orders
export const getAdminOrders = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const skip = (page - 1) * limit;
    const [orders, total] = await Promise.all([
      prisma.orders.findMany({
        skip,
        take: limit,
        include: {
          user: true,
          shop: true,
        },
        orderBy: {
          createdAt: "desc",
        },
      }),
      prisma.orders.count(),
    ]);
    const totalPages = Math.ceil(total / limit);
    res.status(200).json({
      success: true,
      orders,
      currentPage: page,
      totalPages,
      total,
    });
  } catch (error) {
    return next(error);
  }
};

// ─── Seller abandonment analytics ────────────────────────────────────────────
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
      return sendApiError(res, 404, "Shop not found");
    }

    const shopId = shop.id;

    // Paid orders for this shop
    const paidOrders = await prisma.orders.findMany({
      where: { shopId, status: 'Paid', isDeleted: false },
      include: { items: true },
    });

    // Abandoned orders for this shop
    const abandonedOrders = await prisma.orders.findMany({
      where: { shopId, status: 'abandoned', isDeleted: false },
      include: { items: true },
    });

    // Build per-product stats
    const productStats: Record<string, {
      productId: string;
      paidCount: number;
      abandonedCount: number;
      revenueEarned: number;
      revenueLost: number;
    }> = {};

    for (const order of paidOrders) {
      for (const item of order.items) {
        if (!productStats[item.productId]) {
          productStats[item.productId] = {
            productId: item.productId,
            paidCount: 0,
            abandonedCount: 0,
            revenueEarned: 0,
            revenueLost: 0,
          };
        }
        productStats[item.productId].paidCount += item.quantity;
        productStats[item.productId].revenueEarned += item.price * item.quantity;
      }
    }

    for (const order of abandonedOrders) {
      for (const item of order.items) {
        if (!productStats[item.productId]) {
          productStats[item.productId] = {
            productId: item.productId,
            paidCount: 0,
            abandonedCount: 0,
            revenueEarned: 0,
            revenueLost: 0,
          };
        }
        productStats[item.productId].abandonedCount += item.quantity;
        productStats[item.productId].revenueLost += item.price * item.quantity;
      }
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

    return res.status(200).json({
      success: true,
      shopId,
      totalRevenueEarned: Math.round(totalRevenueEarned * 100) / 100,
      totalRevenueLost: Math.round(totalRevenueLost * 100) / 100,
      overallConversionRate: paidOrders.length + abandonedOrders.length > 0
        ? Math.round((paidOrders.length / (paidOrders.length + abandonedOrders.length)) * 100)
        : 0,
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
      recentPaid,
      recentAbandoned,
    ] = await Promise.all([
      prisma.orders.count({
        where: { status: 'Paid', isDeleted: false, createdAt: { gte: thirtyDaysAgo } },
      }),
      prisma.orders.count({
        where: { status: 'abandoned', isDeleted: false, createdAt: { gte: thirtyDaysAgo } },
      }),
      prisma.orders.count({
        where: { status: 'Paid', isDeleted: false, createdAt: { gte: sevenDaysAgo } },
      }),
      prisma.orders.count({
        where: { status: 'abandoned', isDeleted: false, createdAt: { gte: sevenDaysAgo } },
      }),
    ]);

    // Revenue metrics (last 30 days)
    const [earnedResult, lostResult] = await Promise.all([
      prisma.orders.aggregate({
        where: { status: 'Paid', isDeleted: false, createdAt: { gte: thirtyDaysAgo } },
        _sum: { total: true },
      }),
      prisma.orders.aggregate({
        where: { status: 'abandoned', isDeleted: false, createdAt: { gte: thirtyDaysAgo } },
        _sum: { total: true },
      }),
    ]);

    const revenueEarned = earnedResult._sum.total || 0;
    const revenueLost = lostResult._sum.total || 0;

    // Recovery email effectiveness
    const recoveryEmailsSent = await prisma.orders.count({
      where: {
        status: 'abandoned',
        recoveryEmailSentAt: { not: null },
        isDeleted: false,
        createdAt: { gte: thirtyDaysAgo },
      },
    });

    // Top abandoned products platform-wide (last 30 days)
    const abandonedOrderItems = await prisma.order_items.findMany({
      where: {
        order: {
          status: 'abandoned',
          isDeleted: false,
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
        totalCheckoutsStarted: totalPaid + totalAbandoned,
        totalCompleted: totalPaid,
        totalAbandoned,
        conversionRate: totalPaid + totalAbandoned > 0
          ? Math.round((totalPaid / (totalPaid + totalAbandoned)) * 100)
          : 0,
        abandonmentRate: totalPaid + totalAbandoned > 0
          ? Math.round((totalAbandoned / (totalPaid + totalAbandoned)) * 100)
          : 0,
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
        recoveryOpportunity: Math.round(revenueLost * 100) / 100,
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

// cancel order
export const cancelOrder = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { orderId } = req.params;

    if (!orderId) {
      return next(new ValidationError("Order ID is required."));
    }

    const isValidObjectId = /^[0-9a-fA-F]{24}$/.test(orderId);
    if (!isValidObjectId) {
      return next(new NotFoundError("Invalid order ID format."));
    }

    const order = await prisma.orders.findUnique({
      where: { id: orderId },
    });

    if (!order || order.isDeleted) {
      return next(new NotFoundError("Order not found."));
    }

    // Only the order owner can cancel
    if (order.userId !== req.user.id) {
      return res.status(403).json({ success: false, message: "Forbidden." });
    }

    // Can only cancel paid orders
    if (order.status !== "Paid") {
      return next(new ValidationError("Only paid orders can be cancelled."));
    }

    // Can only cancel if not yet packed
    const nonCancellableStatuses = ["Packed", "Shipped", "Out for Delivery", "Delivered"];
    if (order.deliveryStatus && nonCancellableStatuses.includes(order.deliveryStatus)) {
      return next(new ValidationError("Order cannot be cancelled after it has been packed."));
    }

    // Process refund via payment abstraction
    const { processRefund } = await import('../utils/processRefund');
    const refundResult = await processRefund({
      id: order.id,
      paymentMethod: order.paymentMethod,
      paymentIntentId: order.paymentIntentId,
      total: order.total,
    });

    // Update order status
    await prisma.orders.update({
      where: { id: orderId },
      data: {
        status: "Cancelled",
        deliveryStatus: "Cancelled",
        updatedAt: new Date(),
      },
    });

    return res.status(200).json({
      success: true,
      message: "Order cancelled successfully.",
      refund: refundResult,
    });
  } catch (error) {
    return next(error);
  }
};

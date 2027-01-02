import { NextFunction, Response } from "express";
import redis from "@packages/libs/redis";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";
import prisma from "@packages/libs/prisma";
import { stringKeyedOrderIdsFor, withBothTypeScope } from "@packages/utils/shop-scoped-orders";
import { buildWhatsAppUrl } from "@packages/utils/whatsapp";
import { CHANNELS, isCashOnDelivery } from "@packages/utils/payment-method";
import { PriceChangedError, PersonalizationRequiredAtConfirmError, revalidateSessionTotal, resolveCartFromDb } from "../../utils/resolve-cart-pricing";
import { releaseReservation } from "../../utils/stock-reservation";
import { resolveCouponFromDb } from "../../utils/resolve-coupon";
import { releaseCouponClaim } from "../../utils/coupon-claim";
import { completeOrders, CouponCapReachedError, OutOfStockError } from "./shared";
import { sendSessionGone } from "./payment";
import { pathParam } from "@packages/middleware/params";
import { withOrderEvent } from "../../utils/order-events";

// A wa.me link for an order. A seller gets a link to message the customer, a
// customer gets a link to message the shop. Nothing is sent by the server.
export const getOrderWhatsAppLink = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const orderId = pathParam(req, "orderId");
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
      // The route is behind isAuthenticated alone, so an operator arrives here too. The arms are
      // split by who is asking: the unknown-kind sentence is for the arm whose kind we cannot see,
      // and it would misname the three kinds we can.
      const message =
        req.role === "seller"
          ? MONEY_REFUSALS.orderNotFromThisShopRead
          : req.role === "user"
            ? MONEY_REFUSALS.orderOtherAccountRead
            : req.role === "admin"
              ? MONEY_REFUSALS.orderLinkNotForOperator
              : MONEY_REFUSALS.accountKindUnknownRead;
      return res.status(403).json({ message });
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
    // The shared test, not an equality on the stored label: an order an older build or a hand
    // edit labelled `COD` or `Cash-on-Delivery` is cash, and the equality told that buyer's
    // message it was "Paid by card" (row 2247). `CASH_ON_DELIVERY` is the one answer to this
    // question in the tree (packages/utils/payment-method.ts:11) and the same test the provider
    // path uses, so this cannot drift from it.
    const payment = isCashOnDelivery(order.paymentMethod) ? "Cash on delivery" : "Paid by card";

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
      return sendApiError(res, 400, MONEY_REFUSALS.checkoutNotIdentified);
    }

    const sessionData = await redis.get(`payment-session:${sessionId}`);
    if (!sessionData) {
      // The same 404 the other checkout routes answer, with the same code and the
      // same sentence. The page keys its closed-checkout screen on that code, so
      // a bare 404 here left a buyer whose session vanished between the verify
      // call and this click with a red line under a pay button that could no
      // longer work - told nothing had been charged, but shown no way out either.
      //
      // A session that is gone can still belong to a paid order, and then this
      // is a buyer who has already paid being told to start again.
      return await sendSessionGone(res, sessionId, req.user.id);
    }
    const session = JSON.parse(sessionData);
    if (session.userId !== req.user.id) {
      return sendApiError(res, 403, MONEY_REFUSALS.checkoutOtherAccount);
    }
    if (!session.shippingAddressId) {
      return sendApiError(res, 400, "A delivery address is required.");
    }

    // The session's pending order is found by both types the owner column holds. A row written
    // with the caller's id as a plain string was invisible here, so the checkout created a second
    // pending order for the same session: two live orders where the buyer asked for one.
    const stringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", req.user.id);
    const orders = await prisma.orders.findMany({
      where: withBothTypeScope(
        { sessionId, status: "pending_payment" },
        "userId",
        req.user.id,
        stringKeyedIds,
      ),
      include: {
        items: true,
        shop: {
          select: {
            sellerId: true,
            // Read here to refuse cash on a shop that delivers with its own courier, below.
            shippingMode: true,
            sellers: { select: { isBlocked: true, isDeleted: true } },
          },
        },
      },
    });
    if (orders.length === 0) {
      return sendApiError(res, 404, MONEY_REFUSALS.checkoutNoOrderToPlace);
    }

    // A shop on its own delivery table takes prepaid orders only. Bingo's money model is collecting
    // the payment and paying the shop out of the wallet; when the shop's own courier takes the cash,
    // Bingo never holds it and the commission becomes a debt nobody's money is against. Refused here,
    // before the order is placed and before anything is written, with a sentence a buyer can act on -
    // not a disabled button they would have to guess the reason for.
    if (orders.some((order: any) => order.shop?.shippingMode === "own")) {
      return sendApiError(res, 409, MONEY_REFUSALS.ownDeliveryNeedsPrepaid);
    }

    // The card path refuses a blocked or deleted seller when the payment
    // lands; cash on delivery had no check at all, so a blocked seller's
    // products kept selling and the 7-day auto-confirm paid them in full.
    const blockedOrders = orders.filter(
      (order: any) => order.shop?.sellers?.isBlocked || order.shop?.sellers?.isDeleted,
    );
    if (blockedOrders.length > 0) {
      // One order at a time, because each close records its own fact and a single
      // updateMany over the session cannot say which rows it moved. An event that
      // cannot name its order is not a record of anything.
      //
      // This gives up atomicity, and that is the price of the fact: the batch that
      // stood here either closed every order of the session or none, and no row it
      // moved could say which order it moved. What a failure mid-loop leaves is
      // partial: the orders already closed stay closed, the rest stay
      // pending_payment, and the releaseReservation below does not run because the
      // throw never reaches it. That state is recoverable rather than lost, and by
      // two paths rather than by a person noticing: each close is idempotent (its
      // where carries `status: "pending_payment"`, so a retry of this request closes
      // only what is left), and the abandonment sweep closes a stale pending_payment
      // order and gives its reservation back on its own clock. The compensating
      // write below is still keyed on the aggregate - it releases the whole
      // session's reservation once any close landed - which is correct for a
      // session and is why the residue is a set of open orders rather than a set of
      // double-released ones.
      let closedCount = 0;
      for (const order of orders) {
        const closed = await withOrderEvent(
          prisma,
          {
            orderId: order.id,
            kind: "order_closed",
            actorType: "system",
            discriminator: "blocked-seller",
            data: { reason: "a shop in the cart can no longer take orders" },
          },
          {
            where: { id: order.id, sessionId, userId: req.user.id, status: "pending_payment" },
            data: { status: "Cancelled", updatedAt: new Date() },
          },
        );
        closedCount += closed.count;
      }
      if (closedCount > 0) {
        await releaseReservation({
          sessionId,
          items: orders.flatMap((order: any) =>
            order.items.map((item: any) => ({
              productId: item.productId,
              quantity: item.quantity,
            })),
          ),
          reason: `COD checkout with a blocked seller, session ${sessionId}`,
        });
      }
      // The checkout is over without a sale, so the coupon use it held goes back.
      try {
        await releaseCouponClaim({ prisma, sessionId });
      } catch (error) {
        console.error(
          "Could not release the coupon claim of cancelled COD session %s; its expiry will:",
          sessionId,
          error,
        );
      }
      await redis.del(`payment-session:${sessionId}`);
      await redis.del(`payment-session-user:${req.user.id}`);
      return sendApiError(
        res,
        409,
        "A shop in your cart can no longer take orders. Remove its items and try again.",
      );
    }

    // Re-resolve prices before placing: a seller price edit since the session
    // started must not silently place the order at the old total.
    try {
      await revalidateSessionTotal(session, { userId: req.user.id, sessionId });
    } catch (error) {
      if (error instanceof PriceChangedError) {
        return sendApiError(res, 409, error.message);
      }
      // The seller made personalization required after this session started, so
      // the line cannot be made. Same shape as a price change: 409, back to the
      // cart, and the order is not placed.
      if (error instanceof PersonalizationRequiredAtConfirmError) {
        return sendApiError(res, 409, error.message);
      }
      throw error;
    }

    let completed;
    try {
      completed = await completeOrders(
        orders,
        req.user,
        // The channel, and the four predicates that filter this column take their spellings from the
        // same module, so the value written here is one they match.
        { status: "Pending", paymentMethod: CHANNELS.COD },
      );
    } catch (error) {
      if (error instanceof OutOfStockError) {
        return sendApiError(res, 409, "Not enough stock for one of the items.");
      }
      // The code was taken by a checkout that committed first. Nothing has been
      // charged on a cash order, so the buyer is asked to try again without it
      // rather than being charged a total they did not agree to.
      if (error instanceof CouponCapReachedError) {
        // The checkout is over without a sale, so the use it held goes back -
        // the same give-back the blocked-seller path makes. Without it the
        // buyer's allowance stays spent on a code we just told them to remove,
        // and the code reads as one live use against its cap for every other
        // buyer until the claim expires.
        try {
          await releaseCouponClaim({ prisma, sessionId });
        } catch (releaseError) {
          console.error(
            "Could not release the coupon claim of a refused COD session %s; its expiry will:",
            sessionId,
            releaseError,
          );
        }
        // Both session keys go, as they do on the blocked-seller refusal ten
        // lines above. Left in place, the same session could be confirmed again
        // once the cap frees inside the claim's life: completeOrders would then
        // write a redemption for an order the buyer was told had been refused,
        // against an allowance already given back.
        try {
          await redis.del(`payment-session:${sessionId}`);
          await redis.del(`payment-session-user:${req.user.id}`);
        } catch (error) {
          // The refusal has already released the claim, so the state is right
          // either way; this keeps "the refusal always answers 409" true rather
          // than turning a cache error into a 500.
          console.error(
            "Could not delete the session keys of a refused COD session %s:",
            sessionId,
            error,
          );
        }
        return sendApiError(
          res,
          409,
          "This coupon is no longer available. Remove it and check out again.",
        );
      }
      throw error;
    }
    if (completed.length === 0) {
      return sendApiError(res, 409, "This order was already placed.");
    }

    await redis.del(`payment-session:${sessionId}`);
    await redis.del(`payment-session-user:${req.user.id}`);

    return res.status(201).json({
      success: true,
      orderId: completed[0].id,
      orderIds: completed.map((o) => o.id),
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

    if (!couponCode || !Array.isArray(cart) || cart.length === 0) {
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
      // The buyer's own checkout holds a claim for this code, and that claim is
      // the use they are asking about rather than a second one. payment.ts keeps
      // the buyer's live session under this key.
      //
      // The cart is a browse surface, not a commit surface: an outage here must
      // not turn a coupon check into a 500 when it has an answer to give. Without
      // the exclusion the count can come back one high, and the only thing that
      // can produce is a refusal of a code this buyer is already mid-checkout
      // with - the checkout path passes its own session and still decides that
      // correctly.
      let ownSessionId: string | null = null;
      if (req.user?.id) {
        try {
          ownSessionId = await redis.get(`payment-session-user:${req.user.id}`);
        } catch (error) {
          console.error(
            "Coupon check ran without the buyer's own session excluded: could not read the session pointer for user %s:",
            req.user.id,
            error,
          );
        }
      }
      const validated = await resolveCouponFromDb(couponCode, resolvedCart, req.user?.id, {
        ownSessions: ownSessionId ? [ownSessionId] : [],
      });
      return res.status(200).json({
        valid: true,
        discount: validated.discount,
        discountAmount: validated.discountAmount.toFixed(2),
        discountedProductId: validated.discountedProductId,
        discountedProductIds: validated.discountedProductIds,
        discountType: validated.discountType,
        message:
          validated.discountedProductIds.length === 1
            ? "Discount applied to 1 eligible product"
            : `Discount applied to ${validated.discountedProductIds.length} eligible products`,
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

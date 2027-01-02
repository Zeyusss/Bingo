import crypto from "crypto";
import { NextFunction, Request, Response } from "express";

import { Prisma } from "@prisma/client";
import prisma from "@packages/libs/prisma";
import { stringKeyedOrderIdsFor, withBothTypeScope } from "@packages/utils/shop-scoped-orders";
import redis from "@packages/libs/redis";
import { ValidationError } from "@packages/error-handler";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";
import { cardPaymentEnabled, cashOnDeliveryEnabled } from "@packages/utils/payment-method";

import { PriceChangedError, PersonalizationRequiredAtConfirmError, revalidateSessionTotal, resolveCartFromDb, serializeCartForSessionCompare, sessionTotalFromSubtotal } from "../../utils/resolve-cart-pricing";
import { resolveCouponFromDb } from "../../utils/resolve-coupon";
import {
  CLAIM_GRACE_MS,
  claimCouponForCheckout,
  perUserCouponRefusal,
  ensureCouponUsageDocument,
  releaseCouponClaim,
} from "../../utils/coupon-claim";
import { heldUnitsByProduct, releaseReservation, reserveCartStock, transferHeldRows, MAX_CHECKOUT_MS, RESERVATION_MINUTES, RESERVATION_MS, remainingCheckoutMs } from "../../utils/stock-reservation";
import { AuthenticatedRequest, logger, stripe } from "./shared";
import { unset } from "@packages/libs/mongo/unset";

// Money, not arithmetic. Every amount written to an order is rounded to piasters
// where it is computed, and the coupon is allocated in piasters so the shops'
// discounts add up to exactly what the session total subtracted (row 500). The
// line arithmetic and the rounding itself live in utils/money, so this file and
// the session total cannot round the same sums two different ways.
import { platformFeeMinorUnits, splitSessionFee } from "@packages/utils/platform-fee";
import { currentPlatformFeeRate } from "../../utils/platform-fee-rate";

import Stripe from "stripe";
import { recordOrderEventOnly, withOrderEvent } from "../../utils/order-events";
import { allocateOrderNumbers } from "../../utils/order-number";
import { orderNumberIndexName, orderNumberIndexNames } from "../../utils/order-number-index";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { pricedShippingFeeMinorFor, shippingPriceFor, type ShippingPrice } from "@packages/utils/shipping-price";
import { deliveryPromiseFor } from "@packages/utils/shipping-promise";
import { governorateFromAddress } from "@packages/utils/governorate-from-address";
import { loadShippingTables, loadShopShippingTables } from "../../utils/shipping-tables";
import { placesFromAddress } from "@packages/utils/shipping-places";
import { fallbackZoneOf, zoneOfPlaces } from "@packages/utils/shipping-zones";
import { planShopOrders, type ShopOrderPlan } from "../../utils/shop-order-split";

/**
 * Did Stripe itself say the object does not exist?
 *
 * `code: "resource_missing"` proves a resource is gone only when Stripe said it.
 * Anything merely shaped like a Stripe error carrying that code - a wrapped
 * error, a driver error with its own `code`, a test double - must not be read as
 * proof: walking away from a live payment intent leaves a buyer's money
 * unaccounted for, and telling a buyer a seller cannot take cards is a fact about
 * the seller, not about an outage that will pass.
 *
 * This answers that one question and nothing else. A different code at a fifth
 * site wants its own predicate, not a parameter here.
 */
export const isStripeResourceMissing = (error: unknown): boolean => {
  const InvalidRequest = (Stripe as any)?.errors?.StripeInvalidRequestError;
  return (
    typeof InvalidRequest === "function" &&
    error instanceof InvalidRequest &&
    (error as any)?.code === "resource_missing"
  );
};

// An intent in one of these states has money moving or moved; the webhook owns
// the order, so it is never closed as a replaced checkout.
const LIVE_INTENT_STATUSES = new Set(["succeeded", "processing", "requires_capture"]);

/**
 * What a buyer reads when the order-number sequence itself is the fault.
 *
 * The other 409 in this function is contention, and it says so: the checkout is busy, and
 * trying again in a moment is the right thing to do. This one is not that. A duplicate on the
 * order-number index means the counter and the orders disagree, which no retry clears, so the
 * sentence says what happened to the checkout, says no order exists, and sends the buyer to a
 * person rather than to the button again. No timed retry: "in a moment" would be a lie about
 * something that stays broken until somebody fixes the sequence.
 */
/**
 * A duplicate key raised by the order-number index: the one duplicate in this transaction that
 * a retry cannot clear.
 *
 * It is recognised where the order row is written, not where the transaction is retried, because
 * that is the only place the error is provably about the order: Prisma names the collection
 * (`meta.modelName`) and the index (`meta.target`), and an index name alone is not proof - another
 * collection may carry an index of the same name, and Mongo answers that collection's duplicate
 * with that name too. Both facts are required, and the name has to be one the boot matcher
 * accepted (utils/order-number-index.ts), because that matcher takes a hand-written equivalent
 * index under a name of its own.
 */
class OrderNumberFaultError extends Error {
  constructor(cause: unknown) {
    super(
      "The order-number index refused a duplicate number, which the allocator cannot produce: the counter and the orders disagree.",
      { cause },
    );
    this.name = "OrderNumberFaultError";
  }
}

const isOrderNumberDuplicateKey = (error: any): boolean => {
  if (error?.code !== "P2002") return false;
  if (String(error?.meta?.modelName ?? "") !== "orders") return false;
  const target = error?.meta?.target;
  const names = Array.isArray(target) ? target : [target];
  const guarded = orderNumberIndexNames();
  return names.some((name) => guarded.includes(String(name)));
};

const ORDER_NUMBER_FAULT_SENTENCE =
  "Your checkout could not be created and no order was placed. Support needs to check the order-number setup before it can go through. Trying again will not clear it.";

// create payment intent
// A slow address form or a 3-D Secure detour must not expire a live checkout:
// every read slides the hold forward, up to the cap.
//
// A slide that fails is not best effort. The order's checkoutExpiresAt is what
// the sweep reads, so a hold that was not moved forward is an order the sweep
// will abandon while the buyer is still paying for it, and the money then has
// to be given back for a purchase that should never have been taken. The
// failure is returned rather than logged and forgotten, and the caller refuses
// the payment instead of handing out a form.
// Three ways a hold can fail, and they are not the same failure. "expired" and
// "session-gone" are terminal: there is nothing left to hold, so asking again
// cannot work. "not-held" is a Redis or database error, and a retry can repair
// it. The buyer is told something different for each, so the distinction has to
// survive all the way to the page.
type CheckoutWindow =
  | { ok: true; seconds: number }
  | { ok: false; reason: "expired" | "session-gone" | "not-held" };

const slideCheckoutWindow = async (
  sessionId: string,
  session: any,
): Promise<CheckoutWindow> => {
  const startedAt = Date.parse(String(session?.startedAt ?? "")) || Date.now();
  const remainingMs = remainingCheckoutMs(startedAt, Date.now());
  if (remainingMs <= 0) return { ok: false, reason: "expired" };
  const seconds = Math.max(1, Math.floor(remainingMs / 1000));
  try {
    // EXPIRE answers 0 for a key that is already gone and does not throw, so a
    // hold that vanished between the read and here is caught by the result and
    // not only by a Redis error: there is nothing left to slide, and the orders
    // must not be paid for through a session that no longer exists.
    const held = await redis.expire(`payment-session:${sessionId}`, seconds);
    if (held === 0) return { ok: false, reason: "session-gone" };
    if (session?.userId) {
      // The per-user pointer has to outlive its session, or a later checkout
      // would not find this one to release its stock.
      //
      // It is an index, not the hold, so it is renewed on its own and a failure
      // here is logged rather than fatal. Inside the try below, a throwing
      // pointer stopped the checkoutExpiresAt write that the sweep reads: the
      // session's TTL was already extended, so the Redis session outlived the
      // database hold and the sweep would abandon an order the buyer could still
      // pay for. The pointer expiring early is the cheaper failure - it only
      // means a later checkout does not find this session to release it.
      try {
        await redis.expire(`payment-session-user:${session.userId}`, seconds);
      } catch (error: any) {
        // Logged through the service logger, not console: the pointer is an
        // index and this failure is not worth failing a checkout over, but it
        // has to land where the rest of the service's warnings land.
        logger.warning(
          `Could not extend the checkout pointer of session ${sessionId}; the session's own TTL still holds: ${error?.message ?? error}`,
        );
      }
    }
    const moved = await prisma.orders.updateMany({
      where: { sessionId, status: "pending_payment" },
      data: { checkoutExpiresAt: new Date(Date.now() + remainingMs) },
    });
    // The where is the session and pending_payment, so a zero is the session
    // outliving its order: a webhook or an earlier sweep took the order out of
    // pending_payment while Redis still holds the session. The TTL above is
    // extended and nothing in the database says this checkout may be paid for,
    // so the hold was not moved - and returning ok:true here is exactly the
    // failure this function's comment forbids: a form handed out for an order
    // the sweep will abandon while the buyer pays for it. A zero answers the
    // session-gone refusal the caller already gives.
    if (moved.count === 0) return { ok: false, reason: "session-gone" };
  } catch (error) {
    console.error("Could not extend checkout session %s:", sessionId, error);
    return { ok: false, reason: "not-held" };
  }
  return { ok: true, seconds };
};

// One sentence for a checkout that no longer exists, wherever it is noticed. The
// page keys on the code, not the words, so every one of these has to carry it:
// a missing session, one past its cap, and one that vanished mid-request are the
// same thing to the buyer and get the same answer.
export const SESSION_GONE_MESSAGE =
  "This checkout is no longer open, so nothing has been charged. Please start again from your cart.";

//
// A session that is gone is not the same as a checkout that never completed.
// The session outlives the payment by minutes, so the tab that comes back from
// the card form can find no session left while the money has already gone
// through and the order exists. Answering that buyer with this 404 tells them
// nothing was charged and sends them back to a cart that was emptied when the
// order was placed - both false, and a dead end.
//
// The order is asked for the way the other refusals ask for it (paid, else the
// session's first order), not by Paid alone. The session can also expire between
// the intent succeeding and the webhook landing: the order is there, still
// pending_payment, the money is taken, and the cart is still full - so "start
// again from your cart" invites a second charge in that window too. Any order of
// the session is the one to open, and the page routes to it on the same code.
//
// The sentence follows what the order actually says. A Paid row has had its
// money taken; an order that is not Paid has not, whatever the code the page
// routes on, and telling that buyer their payment went through would be the same
// false claim about money this function exists to stop making.
//
// Every caller awaits it inside its own try: this reads the database where
// nothing used to be read, and a promise returned without await would take its
// rejection straight out of the handler's catch - the request would hang
// instead of answering. A failed lookup has to surface as the 5xx the page
// retries, not as a silent hang and never as a claim about the money.
export const sendSessionGone = async (
  res: Response,
  sessionId: string,
  userId: string,
) => {
  // Required, not optional: a caller that omits it would answer the false 404
  // without looking, which is the gap this function exists to close. Every
  // caller already holds the session id.
  // Asked in the same order orderToOpen asks it, so the two answers can be told
  // apart: a Paid row is money that moved, and the first row of a session that
  // has none is an order nobody paid for - a declined card, an abandoned form,
  // a buyer who came back after the session ran out.
  // Scoped to the caller. The session id was the only thing this answer keyed
  // on, and the cash-on-delivery handler reaches here before its ownership
  // check, so a buyer presenting someone else's session id learned
  // paid-vs-unpaid and got the order id back - the order page's own check then
  // stopped them, but the answer was not theirs to have. With the user id in the
  // filter a foreign session answers exactly like an unknown one.
  const paid = await paidOrderOf(sessionId, userId);
  if (paid?.id) {
    return sendAlreadyPaid(res, sessionId, paid.id, userId);
  }
  const pending = await firstOrderOf(sessionId, userId);
  if (pending?.id) {
    return sendCheckoutGoneWithOrder(res, pending.id);
  }
  return res.status(404).json({
    status: "error",
    message: SESSION_GONE_MESSAGE,
    code: "checkout_session_gone",
  });
};

// One refusal for both callers. The buyer is told the checkout cannot be held
// and that nothing was charged, instead of being left on a page whose payment
// would be refunded days later.
//
// Only "not-held" is worth retrying. The other two mean the session is gone, so
// a retry would answer 404 a moment later and - before this distinction existed -
// the page would call that a failed payment, which is a false statement about
// money that was never taken.
const sendCheckoutNotHeld = async (
  res: Response,
  reason: "expired" | "session-gone" | "not-held",
  sessionId: string,
  userId: string,
) => {
  if (reason !== "not-held") {
    return await sendSessionGone(res, sessionId, userId);
  }
  return res.status(503).json({
    status: "error",
    message:
      "We could not hold this checkout open, so nothing has been charged. Please try again in a moment.",
    code: "checkout_not_held",
  });
};

// The order the payment actually completed. Asked for by status, not picked as
// "newest": every order of a checkout is created in the same transaction, so
// two of them can share a createdAt - a tie this codebase has already been
// bitten by - and "newest" then has no tiebreak at all. A
// buyer with two orders in flight was sent to whichever row the database
// happened to return, which can be a sibling that is still pending rather than
// the one the money went to.
//
// The fact is pinned rather than cited: `tests/unit/create-payment-intent.spec.ts` drives it in
// "opens the order the payment completed, not the newest sibling", which is the sentence this
// comment used to borrow from a line number in another file.
//
// The ordering is here for the case where more than one row is Paid: a
// split-shop checkout marks every one of its orders Paid from the same intent,
// so the status alone does not single out a row. (createdAt, id) makes the same
// order come back on every read instead of whichever one the server returns
// first.
const paidOrderOf = async (sessionId: string, userId: string) => {
  // Both types the owner column holds, for the reason the buyer's list reads it that way: a row
  // written with the id as a plain string cannot match a typed filter. This pair decides which
  // order payment-success opens, so a miss here is not a hidden row - it is a buyer sent to a
  // sibling order, or to none.
  const stringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", userId);
  return prisma.orders.findFirst({
    where: withBothTypeScope(
      { sessionId, status: "Paid", isDeleted: false },
      "userId",
      userId,
      stringKeyedIds,
    ),
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
};

// Before the webhook lands, no order of the session reads Paid yet and the buyer
// still has a checkout to be sent to. The session's first order is the one to
// open, and the tie is broken by id so two reads of the same session never
// disagree about which row that is.
const firstOrderOf = async (sessionId: string, userId: string) => {
  const stringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", userId);
  return prisma.orders.findFirst({
    where: withBothTypeScope(
      { sessionId, isDeleted: false },
      "userId",
      userId,
      stringKeyedIds,
    ),
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
};

// The owner is required here too: every caller of these lookups passes it, so
// "no caller reads them unscoped" holds by construction rather than because the
// ownership check happens to run first in each handler.
const orderToOpen = async (sessionId: string, userId: string) =>
  (await paidOrderOf(sessionId, userId)) ?? (await firstOrderOf(sessionId, userId));

// The buyer has already paid for this checkout: the payment succeeded and the
// order is only waiting for its webhook. The 409 carries the order id so the
// checkout page can open the order rather than leave them on a payment form.
const sendAlreadyPaid = async (
  res: Response,
  sessionId: string,
  orderId: string | null,
  userId: string
) => {
  const id = orderId ?? (await orderToOpen(sessionId, userId))?.id;
  return res.status(409).json({
    status: "error",
    message: "The payment for this order has already gone through.",
    code: "payment_already_succeeded",
    ...(id ? { details: { orderId: id } } : {}),
  });
};

// The session is gone and the order it left behind was never paid: a declined
// card, an abandoned payment form, a buyer who came back after the session ran
// out. The order is still where the buyer belongs - the page routes on the same
// code - but nothing is said about money, because none moved.
// Its own code, not payment_already_succeeded: the page routes both to the
// order, and a client reading the code learns what actually happened instead of
// being told a payment went through for an order nobody paid for.
export const CHECKOUT_CLOSED_WITH_ORDER = "checkout_closed_with_order";

const sendCheckoutGoneWithOrder = (res: Response, orderId: string) =>
  res.status(409).json({
    status: "error",
    message:
      "This checkout is closed. Your order is here - open it to see its status.",
    code: CHECKOUT_CLOSED_WITH_ORDER,
    details: { orderId },
  });

// The payment is on its way and cannot be started again. The order id rides
// along so the buyer can tap through instead of being told to look around.
const sendPaymentProcessing = async (
  res: Response,
  sessionId: string,
  userId: string
) => {
  const id = (await orderToOpen(sessionId, userId))?.id;
  return res.status(409).json({
    status: "error",
    message: "This payment is still being processed. Check your order in a moment.",
    code: "payment_processing",
    ...(id ? { details: { orderId: id } } : {}),
  });
};

// Nothing is left to pay for. A buyer who already paid must land on their order,
// not on an empty cart being told to start again: the cart was cleared when the
// order completed, so "start again from your cart" is a dead end for exactly the
// person the payment worked for.
const sendCheckoutClosed = async (
  res: Response,
  sessionId: string,
  userId: string
) => {
  // Asked for by status rather than picked as "newest": see paidOrderOf above
  // for the tie that makes "newest" the wrong question.
  const paid = await paidOrderOf(sessionId, userId);
  if (paid?.id) {
    return sendAlreadyPaid(res, sessionId, paid.id, userId);
  }
  return res.status(409).json({
    status: "error",
    message: "This checkout has closed. Please start again from your cart.",
    // The page needs to tell this refusal apart from one where cash on delivery
    // still works: on a closed checkout the COD button cannot succeed either.
    code: "checkout_closed",
  });
};

/**
 * The checkout session as this file writes it and reads it back.
 *
 * Declared rather than left as `any` for one reason: the writer below and the readers here are two
 * ends of a JSON blob, so without a type the only thing tying the field names together is a string -
 * rename one end and the other falls through to a default with no error anywhere. That is not
 * hypothetical: `goodsTotal` decides whether the platform's commission is taken on the goods or on
 * the postage the shop hands to a carrier, and a fall-through would put it back on the postage
 * silently. With the type, a rename is a compile error at both ends.
 *
 * `goodsTotal` and `shippingTotalMinor` are optional because a session created before delivery was
 * priced carries neither, and both readers have a stated answer for that shape.
 */
type CheckoutSession = {
  userId: string;
  cart: any[];
  sellers: Array<{ sellerId?: string | null; stripeAccountId?: string | null }>;
  /** What the buyer pays: goods less the coupon, plus delivery. */
  totalAmount: number;
  /** Goods less the coupon, before delivery. Absent on a session created before delivery was priced. */
  goodsTotal?: number;
  /** Delivery in piasters, charged once per shipment. Absent on the same pre-delivery sessions. */
  shippingTotalMinor?: number;
  paymentIntentId?: string;
  shippingAddressId?: string | null;
  coupon?: { code?: string; discountAmount?: number } | null;
  startedAt?: string;
};

export const createPaymentIntent = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    // Row 3403: the deploy's card switch. A card placement is refused at the door that asks the
    // provider for the money, before any intent exists, whether the request comes from the checkout
    // page or from anything else that knows this route - the same shape as the cash refusal at
    // checkout.ts:108, and the same literal answer. Only "false" is off, so a deployment that never
    // set CARD_PAYMENT_ENABLED keeps taking card exactly as it did.
    if (!cardPaymentEnabled(process.env.CARD_PAYMENT_ENABLED)) {
      return sendApiError(res, 403, "Card payment is not available.");
    }

    // TODO: [PAYMOB MIGRATION] - When replacing Stripe with Paymob, redesign this to support
    // multi-seller checkout: split payment per seller based on their items in the cart session.
    // This single-seller-per-intent model will need rethinking for multi-seller carts.
    //
    // The buyer's page still sends the seller's Stripe account id; it is not read
    // here any more. Bingo collects the card payment on its own account, so the
    // charge has no destination and no application fee, and a seller's Connect
    // account state cannot block a card order.
    const { amount, sessionId } = req.body;

    if (!sessionId) {
      return sendApiError(res, 400, MONEY_REFUSALS.checkoutNotIdentified);
    }

    const sessionKey = `payment-session:${sessionId}`;
    const sessionData = await redis.get(sessionKey);
    if (!sessionData) {
      return await sendSessionGone(res, sessionId, req.user.id);
    }

    const session: CheckoutSession = JSON.parse(sessionData);
    if (session.userId !== req.user.id) {
      return sendApiError(res, 403, MONEY_REFUSALS.checkoutOtherAccount);
    }

    // The buyer is at the payment step; keep the hold alive while they are. The
    // seconds it returns are the checkout's remaining window, and they are the
    // TTL the session write below carries.
    const window = await slideCheckoutWindow(sessionId, session);
    if (!window.ok) {
      return await sendCheckoutNotHeld(res, window.reason, sessionId, req.user.id);
    }

    // One card payment per shop, and that is now a product decision rather than
    // a limit of the charge: Bingo collects the payment on its own account, so a
    // single intent could cover a whole multi-shop cart. Refunds, the per-order
    // fee share and the payout a seller can withdraw are all read per shop, and
    // splitting one charge across shops is a change to checkout, not a switch to
    // flip. Until that exists, a multi-shop cart pays cash on delivery or checks
    // out one shop at a time. Follow-up: split the payment per shop.
    if (session.sellers.length > 1) {
      return sendApiError(
        res,
        400,
        "Card payment is available when all items come from one shop. Please pay cash on delivery or check out each shop separately."
      );
    }

    // A session can outlive its orders. Stripe's cancellation closes the orders
    // waiting on an intent that was canceled - and once the session holds a
    // replacement, that cancellation is the one this page's retry produces - so
    // a reload or a retry while the session is still alive would otherwise mint
    // an intent for a checkout that has nothing left to pay for. The buyer pays
    // it, the succeeded handler finds no order to complete, and the money lands
    // as an admin notification instead of an order. abandoned stays in the set:
    // the succeeded handler completes abandoned orders, so they can still be
    // paid for. Only Cancelled is final.
    const payableOrders = await prisma.orders.count({
      where: {
        sessionId,
        status: { in: ["pending_payment", "abandoned"] },
        isDeleted: false,
      },
    });
    if (!payableOrders) {
      return sendCheckoutClosed(res, sessionId, req.user.id);
    }

    // Re-resolve prices before charging anything: the session froze prices at
    // checkout start, and a seller edit since then must not bill the stale
    // total. The buyer restarts checkout at the new prices instead.
    try {
      await revalidateSessionTotal(session, { userId: session.userId, sessionId });
    } catch (error) {
      if (error instanceof PriceChangedError) {
        return sendApiError(res, 409, error.message);
      }
      // The seller made personalization required after this session started. The
      // session holds its stock and the buyer is at the last step, so this is the
      // same shape as a price change: 409, back to the cart, check out again.
      if (error instanceof PersonalizationRequiredAtConfirmError) {
        return sendApiError(res, 409, error.message);
      }
      throw error;
    }

    const expectedTotal = session.totalAmount;
    // The figure the commission and the minimum order are taken on: the goods alone. A session created
    // before delivery was priced carries no `goodsTotal`, and on that session `totalAmount` IS the
    // goods figure - the delivery component did not exist yet - so the fallback is not a subtraction
    // and cannot be wrong about the arithmetic it replaces.
    const goodsTotal = Number(session.goodsTotal ?? session.totalAmount);
    if (
      typeof amount !== "number" ||
      Math.abs(amount - expectedTotal) > 0.01
    ) {
      return res.status(400).json({
        status: "error",
        message:
          "The amount does not match this checkout's total. Reload the checkout and try again.",
        code: "amount_mismatch",
      });
    }

    // A minimum order is a minimum of goods. Read off the total, 40 EGP of goods plus 15 of delivery
    // would clear a 50 floor and the shop would sell below the rule the dashboard sets.
    const minimumAmount = 50;
    if (goodsTotal < minimumAmount) {
      return res.status(400).json({
        status: "error",
        message: `The minimum order is ${minimumAmount} EGP of goods. This checkout is ${goodsTotal} EGP of goods, before delivery.`,
        code: "below_minimum",
      });
    }

    const customerAmount = Math.round(expectedTotal * 100);
    // The platform's cut is taken on what the order was worth before the coupon,
    // not on what the buyer paid. The seller creates the code, so the seller
    // carries the whole discount: a 1,000 order with a 200 code charges the buyer
    // 800, takes a 100 fee, and leaves the shop 700 - exactly the 200 short of the
    // 900 it would have earned with no code. Taken on the charge instead, the fee
    // would be 80 and the platform would quietly fund a fifth of a discount it
    // never gave.
    //
    // The rate is the admin setting, read here once per charge; the arithmetic is
    // still packages/utils/platform-fee's, so the fee the intent carries and the
    // fee the seller screens show cannot round differently. The number put on the
    // intent is also written onto the session's orders below (platformFeeMinor),
    // so income is read from an order and a later rate change never rewrites one
    // already paid. Capped at the charge: the fee cannot be larger than the amount
    // it is taken from, and a code deep enough to put ten percent of the
    // pre-coupon value above the whole charge - a 950 code on a 1,000 order,
    // which this checkout's 50 floor allows - would otherwise record a fee bigger
    // than the charge.
    // Goods before the coupon, never the buyer's total: postage is not sales, and a fee taken on it
    // is commission the shop pays for money a carrier received.
    const preCouponTotal = goodsTotal + Number(session.coupon?.discountAmount ?? 0);
    const platformFee = Math.min(
      platformFeeMinorUnits(
        preCouponTotal,
        await currentPlatformFeeRate(session.sellers?.[0]?.sellerId ?? null),
      ),
      customerAmount,
    );
    // The fee the intent charges is the whole checkout's; an order is one shop's
    // part of it. Writing the session fee onto every order made the column a
    // number about the cart read as a number about the order: two shops of 1,000
    // each with 200 taken reported 200 of fee on both rows - 400 against 200
    // charged - and a 100 EGP order inside a 2,000 EGP cart reported a 200 fee
    // and a negative earning. So the fee is split here, at the write, and each
    // order records its own share. Nothing downstream has to apportion: a reader
    // that trusts the column per order is reading what it says.
    //
    // The split is proportional to each order's total over the session total, the
    // way Stripe splits a proportional application-fee reversal, and the last
    // order takes whatever the rounding left so the rows sum to exactly what the
    // intent charged.
    // Three, the count the checkout's own write-conflict retry settled on.
    const FEE_WRITE_ATTEMPTS = 3;

    /**
     * The connection and pool failures a second attempt can fix, for this loop only.
     *
     * This is this loop's threshold, not the tree's. chat-message.consumer.ts holds a wider set
     * - ten codes plus PrismaClientInitializationError by name - because it answers a different
     * question: drop the message or retry the batch, where dropping costs the message and
     * retrying costs latency. Unifying the two would have to pick one of those costs for both
     * callers. Five codes and four message arms are what a bounded three-attempt retry inside
     * one request can afford to wait out, and a wider set here would keep a buyer waiting for
     * failures this loop cannot fix.
     */
    const isConnectionFailure = (error: any): boolean =>
      error?.code === "P1001" ||
      error?.code === "P1002" ||
      error?.code === "P1008" ||
      error?.code === "P1017" ||
      error?.code === "P2024" ||
      /econnreset|etimedout|connection closed|server has closed the connection/i.test(
        String(error?.message ?? error),
      );

    /**
     * The failures a second attempt can fix: the connection, the pool, or two writers
     * landing on the same document. Anything else - a bad value, a missing column, a
     * constraint - fails the same way however many times it is tried, and a duplicate
     * key is not retried here because the fee write keys on the order id, so a P2002
     * means something else is wrong with the row rather than a race to lose.
     */
    // Two facts, kept apart on purpose. `isWriteConflict` answers "another writer got there
    // first" and is the shared module's question, with one definition for the whole tree;
    // `isConnectionFailure` answers "the write never reached the server", which is a different
    // fact and is not a conflict - the write may not have arrived at all. Folding the second
    // into the first would make the shared name mean both, which is the defect that module
    // exists to end. A duplicate key is neither and is not retried here: the fee write keys on
    // the order id, so a P2002 means something else is wrong with the row.
    const isRetryableFeeWriteError = (error: any): boolean =>
      isWriteConflict(error) || isConnectionFailure(error);

    // The fee is a record, not a gate: the intent carries it whatever happens
    // here, so a failed write is logged and the checkout goes on.
    const recordPlatformFee = async (
      intentId: string,
      feeMinor: number,
      fundsHeldBy: "platform" | "seller",
    ) => {
      // The fee write is tried more than once, because "logged and the checkout goes
      // on" is the right shape for the buyer and the wrong one for the shop: until the
      // fee lands, the order's fee reads as unknown, and an unknown fee is exactly what
      // keeps the repair sweep away from the earning (feeUnknownForShop). Three
      // attempts with a short, growing pause, the shape the checkout below already
      // uses for its own write conflict.
      //
      // Only the failures a second attempt can fix are retried. A value the column
      // refuses, a constraint the write violates or a duplicate key fails the same way
      // every time, and retrying it would only delay the log line that names the
      // orders and the intent.
      let attempts = 0;
      let feeError: any = null;
      while (attempts < FEE_WRITE_ATTEMPTS) {
        attempts += 1;
        try {
          // Read first: the share is a function of this order's total against the
          // session's, so one blind updateMany cannot write it.
          const rows = await prisma.orders.findMany({
            where: { sessionId, status: "pending_payment" },
            select: { id: true, total: true, discountAmount: true },
            orderBy: { id: "asc" },
          });
          for (const share of splitSessionFee(rows as any[], feeMinor, preCouponTotal)) {
            await prisma.orders.updateMany({
              // The status is in the filter as well, so an order that completed
              // between the read and the write keeps the fee its intent carried.
              where: { id: share.id, status: "pending_payment" },
              // `fundsHeldBy` is written with the fee and from the same answer: who
              // is holding this money is a fact about the intent, and the wallet
              // reads it to decide whether an order may ever earn. Written in this
              // update rather than a second one so the two can never disagree.
              //
              // The fee marker rides the same write for the same reason. A fee
              // written without it reads as unknown and under-reports the shop's
              // earning; a marker without the fee reads as a waived commission and
              // credits the shop the whole order; and either order of two separate
              // statements can fail between them. Both fields or neither: a failed
              // write leaves 0 and no marker, which is "unknown".
              data: {
                platformFeeMinor: share.feeMinor,
                platformFeeRecordedAt: new Date(),
                fundsHeldBy,
              },
            });
          }
          // The writes landed, so leave here rather than at the loop's condition.
          // Without this the happy path runs the loop to its last attempt - writing
          // the same rows three times - and then reaches the log below, which reports
          // a failure that never happened. The exit is for the log as much as for the
          // loop: undoing it alone turns every good checkout into that alarm.
          return;
        } catch (error: any) {
          feeError = error;
          if (attempts === FEE_WRITE_ATTEMPTS || !isRetryableFeeWriteError(error)) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25 * attempts));
        }
      }
      // The same exit a second time, for the log rather than the loop: only a failed
      // write has anything to report, and this line is what says so if the return
      // above is ever removed.
      if (!feeError) return;
      // Recoverable from Stripe, but only if the log names both rows: the
      // orders it failed on and the intent that carries the fee.
      let orderIds = "unknown (the lookup failed too)";
      try {
        const rows = await prisma.orders.findMany({
          where: { sessionId, status: "pending_payment" },
          select: { id: true },
        });
        orderIds = rows.map((row: { id: string }) => row.id).join(", ") || "none";
      } catch {
        /* keep the placeholder */
      }
      logger.error(
        `[payment] Could not record the ${feeMinor} minor-unit platform fee on order(s) ${orderIds} of session ${sessionId}; it is on Stripe intent ${intentId} (${feeError?.message}) after ${attempts} attempt${attempts === 1 ? "" : "s"}.`
      );
    };

    // Remounts, double clicks and retries must not mint a second chargeable
    // intent for the same checkout. Reuse the intent the session already
    // holds while it is still payable; only a changed total updates it.
    //
    // Only two states may be replaced, and both mean the stored intent will
    // never take money: Stripe reports it canceled, or Stripe no longer knows
    // it. Anything else stops here. A succeeded intent means the buyer has
    // paid - the orders may still read pending_payment only because the webhook
    // has not landed - and minting a payable replacement there would let them
    // pay twice on a page that just told them it worked. processing is a
    // payment in flight and has the same shape.
    if (session.paymentIntentId) {
      try {
        const existing = await stripe.paymentIntents.retrieve(
          session.paymentIntentId
        );
        const payable = [
          "requires_payment_method",
          "requires_confirmation",
          "requires_action",
        ].includes(existing.status);
        if (payable) {
          // A fee minted before this change is still taken by Stripe on every
          // reuse of that intent, and nothing here can remove it: Stripe has no
          // update that unsets an application fee, so it follows the intent for
          // the rest of its life.
          const mintedApplicationFee =
            typeof existing.application_fee_amount === "number" &&
            existing.application_fee_amount > 0
              ? existing.application_fee_amount
              : null;
          if (existing.amount !== customerAmount) {
            await stripe.paymentIntents.update(existing.id, {
              amount: customerAmount,
              // Stamped only for an intent that carries no application fee. On
              // one that does, the stamp would hold the recomputed fee and a
              // later reuse of this same intent would read it back as if it were
              // what Stripe takes.
              ...(mintedApplicationFee === null
                ? { metadata: { platformFeeMinor: String(platformFee) } }
                : {}),
            });
          }
          // The amount does not decide which fee gets recorded. An intent minted
          // before this change still carries an application fee, and Stripe keeps
          // taking that on a reuse whether the amount changed or not, because
          // nothing here clears it - so that number is the one the books must
          // record, on both paths, or the straddle window books a fee the charge
          // never took. The metadata is the next record, written above when the
          // amount changed, and the computed fee is the last: it is right only
          // for an intent minted after this change, which carries no application
          // fee. Recorded on the unchanged path too, so a write that failed on an
          // earlier visit is tried again.
          const heldFee =
            mintedApplicationFee ??
            (existing.amount !== customerAmount
              ? platformFee
              : Number(existing.metadata?.platformFeeMinor ?? platformFee));
          await recordPlatformFee(
            existing.id,
            Number.isFinite(heldFee) ? heldFee : platformFee,
            // An intent minted before the charge moved onto the platform's account
            // still transfers the sale to the seller's connected account when it
            // is paid, so the money is the seller's and the wallet must not count
            // it. Stripe has no update that removes a transfer or an application
            // fee, so this follows the intent rather than the deploy.
            // The fact is the transfer itself, not the fee: an intent minted
            // before the switch whose fee floored to zero still carries a
            // destination and still pays the seller at capture, so reading the fee
            // as a proxy would record "platform" for money the platform never
            // holds.
            existing.transfer_data?.destination ? "seller" : "platform"
          );
          return res.send({ clientSecret: existing.client_secret });
        }
        if (existing.status === "succeeded") {
          return sendAlreadyPaid(res, sessionId, null, req.user.id);
        }
        if (existing.status === "processing") {
          return sendPaymentProcessing(res, sessionId, req.user.id);
        }
        if (existing.status !== "canceled") {
          // A status this code does not know: stop rather than mint a second
          // chargeable intent on a guess.
          return sendApiError(
            res,
            409,
            "This payment could not be started again. Please check your order or start a new checkout."
          );
        }
      } catch (error: any) {
        // An intent Stripe no longer knows is the other replaceable state. Only
        // Stripe's own answer counts: a wrapped error carrying the code is not
        // proof the intent is dead.
        if (!isStripeResourceMissing(error)) throw error;
      }
    }

    // The intent this one replaces, when the stored one can no longer be paid.
    // It is part of the key below, because without it a replacement cannot be
    // minted at all: Stripe answers a repeated key with the object it already
    // holds, so the buyer got the dead intent's client secret back and the page
    // had no way forward.
    const replacingIntentId = session.paymentIntentId ?? null;

    const paymentIntent = await stripe.paymentIntents.create(
      {
        amount: customerAmount,
        currency: "EGP",
        allowed_payment_method_types: ["card"],
        // No destination and no application fee: the payment lands on Bingo's
        // own account and the seller's share is owed from there. The fee is
        // still computed and recorded on the orders below, because income and
        // the seller's net are read from those columns.
        metadata: {
          sessionId,
          userId: req.user.id,
          // The fee the orders below record is read back from here on a reuse, so
          // it stays a number the charge was minted with rather than whatever the
          // rate says later. The intent no longer carries an application fee, so
          // this is the only place it lives on the charge.
          platformFeeMinor: String(platformFee),
        },
      },
      // Same session + same total collapsing into one intent even when two
      // requests race; a changed total is a new intent on purpose.
      //
      // A replacement adds the id of the intent it replaces, and that is the
      // whole of its uniqueness: an intent id is minted once by Stripe and a
      // session never points back at one it has left, so one dead intent can
      // only ever produce one replacement key. A redelivery or a concurrent
      // duplicate recomputes the same key - it is a pure function of the
      // session, the amount and the intent the session still stores - so Stripe
      // returns the replacement it already created rather than making a second.
      {
        idempotencyKey: replacingIntentId
          ? `pi-${sessionId}-${customerAmount}-replacing-${replacingIntentId}`
          : `pi-${sessionId}-${customerAmount}`,
      }
    );

    // The object create returned is checked too, not just the one read from the
    // session: if the session write of a replacement was lost, the key replays
    // that replacement and Stripe hands back an intent that may already have
    // been paid. The page would then show a payment form for money already
    // taken.
    if (paymentIntent.status === "succeeded") {
      return sendAlreadyPaid(res, sessionId, null, req.user.id);
    }
    if (paymentIntent.status === "processing") {
      return sendPaymentProcessing(res, sessionId, req.user.id);
    }

    // The live-order check above is a read-then-act, and the session write lands
    // after the Stripe call: a cancellation can close the orders in between. So
    // read them again now that the intent exists, and if nothing is left to pay
    // for, take the intent back out of circulation instead of leaving a
    // chargeable one behind. Cancelling is safe on a brand-new intent, and a
    // cancel that fails is logged rather than swallowed: the intent is then
    // payable and somebody has to know.
    const liveAfterMint = await prisma.orders.count({
      where: {
        sessionId,
        status: { in: ["pending_payment", "abandoned"] },
        isDeleted: false,
      },
    });
    if (!liveAfterMint) {
      try {
        await stripe.paymentIntents.cancel(paymentIntent.id);
      } catch (cancelError: any) {
        logger.error(
          `[payment] Minted ${paymentIntent.id} for session ${sessionId} after its orders closed, and could not cancel it: ${cancelError?.message}. It is payable and needs reconciliation.`
        );
      }
      return sendCheckoutClosed(res, sessionId, req.user.id);
    }

    // Remember the intent on the session: retries reuse it, and the webhook
    // can tell its own delivery apart from a second intent paid for the
    // same checkout.
    //
    // The write carries the window's remaining seconds, not KEEPTTL. KEEPTTL
    // leaves the key's expiry alone - and when the key is already gone it
    // creates one with no expiry at all. This lands after the Stripe call, so
    // the session can have expired in between, or a replaced checkout can have
    // deleted it; either way the buyer's session then lived forever, pointing
    // at orders the sweep was about to abandon, and a payment on it was still
    // completed because the webhook claims abandoned orders too. XX keeps the
    // same write from re-creating a key that is no longer there: a session that
    // is gone stays gone instead of being resurrected by a request that started
    // before it died.
    session.paymentIntentId = paymentIntent.id;
    const sessionWritten = await redis.set(
      sessionKey,
      JSON.stringify(session),
      "EX",
      window.seconds,
      "XX"
    );

    // XX does its work by doing nothing: the key is gone, so there is no write
    // and no error. The intent is still stamped on the orders below and the
    // webhook still claims abandoned orders, so a payment can still be matched -
    // what is lost is the session's own record of it, the thing somebody
    // reconciling goes looking for. Logged so that case is visible rather than
    // invisible, and not made fatal: a checkout that fails over a log line's
    // precondition is worse than the gap it was trying to report.
    if (!sessionWritten) {
      logger.warning(
        `[payment] Session ${sessionId} was gone when intent ${paymentIntent.id} was recorded, so the write with XX did nothing. The intent is on the orders and the webhook can still match it, but the session does not hold it.`
      );
    }

    // Stamp the intent on the session's pending orders too: the redis session
    // expires after 10 minutes, but the cron, the recovery job and the webhook
    // all need to know which intent belongs to these orders an hour later.
    await prisma.orders.updateMany({
      where: { sessionId, status: "pending_payment", AND: [unset("paymentIntentId")] },
      data: { paymentIntentId: paymentIntent.id },
    });
    // A freshly minted intent carries no transfer and no application fee: the
    // charge lands on the platform's account, so the platform holds this money and
    // the seller's wallet is where it is owed from.
    await recordPlatformFee(paymentIntent.id, platformFee, "platform");

    res.send({
      clientSecret: paymentIntent.client_secret,
    });
  } catch (error) {
    return next(error);
  }
};

// create payment session
/**
 * Refuse a destination that cannot be priced, before anything is charged or held.
 *
 * Two sentences, because they are two different fixes: a zone nobody has priced is an
 * administrator's, and an address nobody can place is the buyer's. Collapsing them into one
 * "we cannot ship here" tells neither of them what to do, and a count fed by both never reaches
 * zero.
 */
const sendDestinationUnpriced = (
  res: any,
  price: Extract<ShippingPrice, { ok: false }>,
  // Whose table refused. The buyer's next step is different in each case - a platform zone is an
  // administrator's setting, a shop's own zone is the shop's - so the sentence names the right one
  // rather than sending somebody to a dashboard that cannot fix it.
  source: "platform" | "shop" = "platform",
) => {
  if (price.reason === "destination_unknown") {
    return res.status(422).json({
      status: "error",
      code: "shipping_destination_unknown",
      message:
        "We could not tell which governorate this delivery address is in, so delivery cannot be " +
        "priced for it. Nothing was charged and nothing was reserved. Check the city on the " +
        "address and try again.",
    });
  }
  const where = price.governorateEn ? ` to ${price.governorateEn}` : "";
  const zone = price.zoneName ? `the ${price.zoneName} zone` : "that zone";
  if (source === "shop") {
    return res.status(422).json({
      status: "error",
      code: "shipping_zone_unpriced",
      message:
        `Delivery${where} is not priced yet on this shop's own delivery rates, so this order cannot ` +
        `be placed. Nothing was charged and nothing was reserved. The shop sets the price for ${zone} ` +
        `in its delivery settings; once it is set, this checkout will go through.`,
    });
  }
  return res.status(422).json({
    status: "error",
    code: "shipping_zone_unpriced",
    message:
      `Delivery${where} is not priced yet, so this order cannot be placed. Nothing was charged ` +
      `and nothing was reserved. An administrator sets the price for ${zone} in the dashboard; ` +
      `once it is set, this checkout will go through.`,
  });
};

export const createPaymentSession = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    // Row 3403, and the correction that came with it: this route is NOT the card door. It is
    // payment-method agnostic, it is the only writer of the session key the cash door reads
    // (`payment-session:<id>`, read by confirmCashOnDelivery), and the cart posts here before the
    // buyer ever sees a payment method. Refusing it on the card switch alone took cash down with
    // card: no session, no checkout page, no cash order - on exactly the deployment this row exists
    // to serve. The card gate belongs on create-payment-intent, which is the route that mints card
    // money; this one refuses only a deployment that takes nothing at all, where a session would
    // reserve stock for an order nobody can pay for.
    if (
      !cardPaymentEnabled(process.env.CARD_PAYMENT_ENABLED) &&
      !cashOnDeliveryEnabled(process.env.ENABLE_COD)
    ) {
      return sendApiError(
        res,
        403,
        "This shop is not taking payments right now. Nothing was charged and no order was placed.",
      );
    }

    const { cart, selectedAddressId, coupon } = req.body;
    const userId = req.user.id;
    if (!cart || !Array.isArray(cart) || cart.length === 0) {
      return next(new ValidationError("Cart is empty or invalid."));
    }

    // An order always needs a delivery address, and it must belong to the person ordering.
    if (typeof selectedAddressId !== "string" || !/^[0-9a-fA-F]{24}$/.test(selectedAddressId)) {
      return next(new ValidationError("Please add an address first."));
    }
    const ownAddress = await prisma.address.findFirst({
      where: { id: selectedAddressId, userId },
      select: { id: true },
    });
    if (!ownAddress) {
      return next(new ValidationError("Delivery address not found."));
    }

    // One active session per user, and what it still holds. Read before the
    // cart is resolved: a buyer re-checking out a cart they already hold must
    // not be told the item is out of stock when the units are their own.
    const userSessionKey = `payment-session-user:${userId}`;
    const existingSessionId = await redis.get(userSessionKey);
    const ownHeld = existingSessionId
      ? await heldUnitsByProduct(existingSessionId)
      : new Map<string, number>();

    const { cart: resolvedCart, subtotal } = await resolveCartFromDb(
      cart.map((item: any) => ({
        id: item.id,
        quantity: item.quantity,
        selectedOptions: item.selectedOptions,
        personalizationData: item.personalizationData,
      })),
      { ownHeld },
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
      // The buyer's own live session holds a claim for this code, and that claim
      // is the use they are asking about, not a second one.
      validatedCoupon = await resolveCouponFromDb(couponCode, resolvedCart, userId, {
        ownSessions: existingSessionId ? [existingSessionId] : [],
      });
    }

    const normailizedCart = serializeCartForSessionCompare(resolvedCart);

    // Set when this checkout replaces an older session. It runs only after the
    // new reservation has committed, so the old hold is never given back
    // before the new one is taken.
    let closeReplacedSession: (() => Promise<void>) | null = null;
    if (existingSessionId) {
      const existingKey = `payment-session:${existingSessionId}`;
      const data = await redis.get(existingKey);
      if (data) {
        const session = JSON.parse(data);
        // A session with nothing left to pay for must not be handed back. Its
        // orders were closed - by a cancellation, by the sweep - and returning
        // it here sends the buyer round the same loop one screen later: cart,
        // checkout, the same closed session, the 409 again. Falling through is
        // the path a changed cart already takes, and it mints a fresh session
        // below.
        const liveForExisting = await prisma.orders.count({
          where: {
            sessionId: existingSessionId,
            status: { in: ["pending_payment", "abandoned"] },
            isDeleted: false,
          },
        });
        if (
          session.userId === userId &&
          (session.shippingAddressId ?? null) === (selectedAddressId ?? null) &&
          serializeCartForSessionCompare(session.cart) === normailizedCart &&
          liveForExisting > 0
        ) {
          return res.status(200).json({ sessionId: existingSessionId });
        }

        // The buyer changed the cart or address: the replaced session gives
        // its reserved stock back and its payment intent is cancelled, so a
        // half-finished old checkout can neither hold stock nor still charge.
        //
        // Its pending_payment orders have to be closed here too. Left in
        // pending_payment, the abandonment cron would find them past the
        // reservation window and release the same stock a second time - and
        // that second release lands on whatever reservation exists by then,
        // which is this buyer's new session or another buyer's checkout.
        const replacedOrders = await prisma.orders.findMany({
          where: { sessionId: existingSessionId, status: "pending_payment" },
          select: {
            id: true,
            paymentIntentId: true,
            items: { select: { productId: true, quantity: true } },
          },
        });
        closeReplacedSession = async () => {
          // Money first, state second. The old checkout's intents are cancelled
          // before anything this session holds is given up: a cancel that fails
          // means the buyer's old tab can still pay, and abandoning the orders
          // and releasing their stock first would leave a paid order with no
          // stock and no owner. Every intent the session could charge is
          // checked - its own, and any recorded on its orders - because an order
          // carrying a different intent is a second way to pay.
          const replacedIntents = [
            ...new Set(
              [session.paymentIntentId, ...replacedOrders.map((order) => order.paymentIntentId)].filter(
                (intentId): intentId is string => Boolean(intentId),
              ),
            ),
          ];
          for (const intentId of replacedIntents) {
            try {
              await stripe.paymentIntents.cancel(intentId);
              continue;
            } catch (cancelError) {
              // A failed cancel is only safe to walk away from when the intent
              // is provably dead. A succeeded intent, one mid-challenge, one
              // already processing, and a Stripe that cannot be read all may
              // still take the money, so they leave the orders pending for the
              // webhook or the sweep to settle. What counts as payable here is
              // wider than LIVE_INTENT_STATUSES: requires_payment_method and
              // requires_action are exactly what an old tab holds.
              if (isStripeResourceMissing(cancelError)) continue;
              let status: string | null = null;
              try {
                status = (await stripe.paymentIntents.retrieve(intentId)).status;
              } catch (lookError) {
                if (isStripeResourceMissing(lookError)) continue;
                status = null;
              }
              if (status === "canceled") continue;
              console.error(
                `Replaced session ${existingSessionId} keeps its orders: payment intent ${intentId} is ${status ?? "unreadable"}, so it may still charge (${cancelError}).`,
              );
              return;
            }
          }
          // The replaced checkout's claim is already gone: the new checkout
          // deleted it in its own transaction and moved the use. This release is
          // for the claim the new checkout did not take over, which is the one
          // holding a different code, and it keeps a row from outliving the
          // session it belongs to either way.
          try {
            await releaseCouponClaim({ prisma, sessionId: existingSessionId });
          } catch (error) {
            console.error(
              "Could not release the coupon claim of replaced session %s; its expiry will:",
              existingSessionId,
              error,
            );
          }
          let releasedLines = 0;
          for (const replaced of replacedOrders) {
            // Claim the transition, so the cron and this path can never both
            // release the same order's reservation.
            const claimed = await withOrderEvent(
              prisma,
              {
                orderId: replaced.id,
                kind: "payment_abandoned",
                actorType: "buyer",
                actorId: req.user.id,
                discriminator: `replaced-session:${existingSessionId}`,
                data: { reason: "the buyer started a new checkout" },
              },
              {
              // Not a stamped order: needsReconciliationAt means the
              // reconciliation already took this order's units back, and the
              // stamp leaves the status it read, so a stamped order can still
              // read pending_payment and look claimable here. Claiming it would
              // abandon it and write recoveryEmailSentAt, which suppresses the
              // recovery email for an order the sweep has already handed to a
              // person. The release this path would also make is a no-op for any
              // session the reservation table tracks - releaseReservation only
              // moves rows still in "held", and the sweep already moved them -
              // so what the guard saves is the status and the stamp, not a
              // second counter move.
              where: {
                id: replaced.id,
                status: "pending_payment",
                AND: [unset("needsReconciliationAt")],
              },
              data: {
                status: "abandoned",
                updatedAt: new Date(),
                // The buyer did not walk away, they changed their cart and
                // are still checking out: no "you left something behind"
                // email for a cart they already replaced.
                recoveryEmailSentAt: new Date(),
              },
            });
            if (claimed.count !== 1) {
              // Taken by another writer between the read above and this claim:
              // the sweep stamped it, the cron abandoned it, or the webhook paid
              // it. Skipping is the right move, but it is the one outcome that
              // leaves an order of the replaced session open, and until now
              // nothing recorded it - releasedLines does not move, so the
              // fallback below cannot tell "no order to close" from "every
              // order skipped".
              console.error(
                `Replaced session ${existingSessionId} left order ${replaced.id} alone: its claim was taken by another writer.`,
              );
              continue;
            }
            releasedLines += replaced.items.length;
            await releaseReservation({
              sessionId: existingSessionId,
              items: replaced.items,
              reason: `session ${existingSessionId} replaced`,
            });
          }
          if (releasedLines === 0 && replacedOrders.length === 0) {
            // No pending order to close at all (an older session that never
            // produced one): release what the session itself holds.
            //
            // Not when there were orders and none of them was claimed. Every way
            // a claim can miss leaves the units accounted for - the cron
            // abandoned the order and gave them back, the webhook paid it and
            // commitReservation converted the counter, or a reconciliation
            // stamped it after taking them back - so a release here would be a
            // second one. For a session the reservation table tracks that is a
            // no-op, and a session with no rows releases nothing at all: it logs
            // at error and writes no product, so a second release here cannot
            // take another buyer's units either.
            await releaseReservation({
              sessionId: existingSessionId,
              items: (session.cart ?? []).map((item: any) => ({
                productId: item.id,
                quantity: item.quantity,
              })),
              reason: `session ${existingSessionId} replaced`,
            });
          } else if (releasedLines === 0) {
            // The decision, not only the skip above: a hold with no release in
            // the log reads as the bug, and this says the release was withheld
            // on purpose.
            console.error(
              `Replaced session ${existingSessionId} left its own hold alone: none of its ${replacedOrders.length} order(s) was claimed, so their units are already accounted for.`,
            );
          }
          await redis.del(existingKey);
          // The pointer still names this session unless a second tab started
          // its own checkout while the order transaction ran: deleting it then
          // would wipe that tab's id and leave its session unreachable. Same
          // guard the Redis-failure path below uses.
          const pointer = await redis.get(userSessionKey);
          if (pointer === existingSessionId) {
            await redis.del(userSessionKey);
          }
        };
      }
    }

    // The id is minted first: the reservation rows are keyed by it, so a retry
    // of this checkout finds its own hold instead of reserving a second time.
    const sessionId = crypto.randomUUID();

    const uniqueShopIds = [...new Set(resolvedCart.map((item) => item.shopId))];
    const shops = await prisma.shops.findMany({
      where: {
        id: { in: uniqueShopIds },
      },
      select: {
        id: true,
        sellerId: true,
        // Read for one reason: the carrier's promise is per directed pair, so the shop's own
        // governorate is the origin. It is free text, so it is resolved the same way a buyer's
        // address is, and a shop whose address names no governorate answers with the destination
        // zone's default and says so in `promisedDeliverySource` rather than guessing a pair.
        address: true,
        sellers: {
          select: {
            stripeId: true,
          },
        },
      },
    });

    // The promise is a property of the directed pair, so the origin is the shop's own governorate.
    // Resolved from its free-text address the same way a buyer's is; a shop whose address names no
    // governorate we serve answers from the destination zone's default and says so in
    // `promisedDeliverySource`, rather than guessing a pair.
    const shopGovernorateById = new Map<string, number | null>(
      shops.map((shop: any) => [
        shop.id,
        governorateFromAddress({ city: shop.address, street: shop.address })?.id ?? null,
      ]),
    );
    const sellerData = shops.map((shop: any) => ({
      shopId: shop.id,
      sellerId: shop.sellerId,
      stripeAccountId: shop?.sellers?.stripeId,
    }));
    let shippingAddressSnapshot: any = null;
    if (selectedAddressId) {
      try {
        const addressRecord = await prisma.address.findFirst({
          where: { id: selectedAddressId, userId },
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

    // Delivery is priced here, and this is the first thing in the checkout that can refuse it.
    //
    // Here specifically - before any order row, before any reservation and, above all, before any
    // payment intent is minted. A refusal that lands after a card is authorised leaves a hold on a
    // buyer's money for an order that will never exist, and the buyer sees that hold as a charge
    // until it drops. The failure this ordering prevents is the only one among the possible designs
    // that takes money wrongly without taking a payment.
    //
    // It refuses per destination, not per shop: a shop with five zones priced and one unset keeps
    // selling to the five, because the gate asks about this buyer's address rather than about the
    // shop's readiness.
    //
    // The two refusals are different sentences because they are different people's work: an unpriced
    // zone is an administrator's two-minute fix and is what the dashboard counts; an address that
    // names no governorate we serve is the buyer's field to fix and is deliberately not counted, or
    // the count would be fed by unreadable addresses and never reach zero.
    const shippingTables = await loadShippingTables();
    const shippingAddress = shippingAddressSnapshot ?? {};
    const destination = shippingPriceFor({
      address: shippingAddress,
      zones: shippingTables.zones,
      overrides: shippingTables.overrides,
    });
    // One delivery per shop's order, because two shops are two parcels - and the parcels need not
    // cost the same. A rate can be a share of what a shop sells (after the coupon) and a figure per
    // unit it ships, so each order's fee is computed from its own goods and its own units, and the
    // session carries their sum.
    //
    // The cart is split into orders here, once, and the rows below are written from the same split.
    // The coupon's share per shop decides what each order's goods are worth, so a second copy of that
    // arithmetic is how a session and the orders it creates come to disagree by a piaster.
    // A shop that prices its own delivery gets a second answer for its own parcel, and that answer is
    // the one charged when it has one: the platform's table is the default, not the ceiling. The
    // platform's price stays the fallback for every shop, which is what stops a seller leaving an
    // address their own table does not cover unpriced - checkout still has to be able to price every
    // address in the country.
    const ownTables = await loadShopShippingTables(uniqueShopIds);
    const shopOrders: Array<
      ShopOrderPlan & { price: Extract<ShippingPrice, { ok: true }>; shippingFeeMinor: number }
    > = [];
    for (const plan of planShopOrders({ cart: resolvedCart, coupon: validatedCoupon })) {
      const ownZones = ownTables.get(plan.shopId);
      // A shop's own table answers in three ways and they are not the same answer:
      //  - it prices the parcel: that is the price;
      //  - a zone of the shop covers the address and nobody has set that zone's rate: REFUSED. A
      //    seller who leaves a zone unpriced is saying they do not ship there, so charging the
      //    platform's rate for it would override their decision on their own rates;
      //  - no zone of the shop covers the address: the platform's price, which is the fallback this
      //    mode exists beside and what keeps a seller from leaving a place with no answer at all.
      //
      // Which of the last two it is cannot be read off the refusal: `shippingPriceFor` answers
      // `zone_unpriced` both when a zone matched with no rate AND when nothing matched at all and the
      // table has no fallback, and those two are opposite decisions here. So the question is asked of
      // the shop's own table directly - is there a zone of the shop that answers this address, or a
      // fallback that answers everything - and only a table with an answer gets to refuse.
      const own =
        ownZones &&
        (zoneOfPlaces(ownZones, placesFromAddress(shippingAddress).places) !== null ||
          fallbackZoneOf(ownZones) !== null)
          ? shippingPriceFor({
              address: shippingAddress,
              zones: ownZones,
              overrides: shippingTables.overrides,
              goodsMinor: plan.goodsAfterCouponMinor,
              itemCount: plan.itemCount,
            })
          : null;
      const price = own ?? destination;
      // One cart places every order in it, so a single parcel nothing can price refuses the cart -
      // with the sentence and the code the destination has always answered with. Nothing is written
      // or charged before this line, which is why the refusal still lands before a card is touched.
      if (!price.ok) {
        // Which table refused decides whose setting the buyer is told about.
        return sendDestinationUnpriced(res, price, own ? "shop" : "platform");
      }
      shopOrders.push({
        ...plan,
        price,
        // The fee this order is charged, computed once: the session total is the sum of these and
        // each row below writes its own, so the buyer is charged exactly what the intent asks for.
        shippingFeeMinor: pricedShippingFeeMinorFor(
          price,
          plan.goodsAfterCouponMinor,
          plan.itemCount,
        ),
      });
    }
    const shippingTotalMinor = shopOrders.reduce((sum, order) => sum + order.shippingFeeMinor, 0);

    // What the buyer pays: goods less the coupon, plus delivery. The order rows keep their goods
    // total and carry the delivery figure in their own column.
    //
    // The goods figure is carried on the session BESIDE the delivery one, because two readers take a
    // share of it and neither may see the postage: the platform's commission and the minimum order are
    // both measured on what the shop sells, and delivery is money the shop hands to a carrier and
    // never keeps. Both of those read `session.totalAmount` until delivery was added to it, which is
    // how a fee came to be taken on postage. Re-deriving the goods figure there by subtracting the
    // delivery back out of the total would be the same substitution inverted - right for one extra
    // component and wrong the day a second one arrives - so the figure the charge is priced from is
    // written here, once, next to the total it is part of.
    const goodsTotal = sessionTotalFromSubtotal(subtotal, validatedCoupon);
    // `shippingTotalMinor` is piasters and the session total is pounds, so the delivery figure is
    // divided here: the order column keeps the piasters it was priced in. This is not the only
    // division in the tree, and saying so was wrong - `resolve-cart-pricing.ts` divides the same
    // column again to rebuild this total and compare it against the session on the cart re-price
    // check that runs before every checkout. The two agree because both are this one figure over
    // 100, not because there is one of them; a change here has to be made there too.
    const totalAmount = goodsTotal + shippingTotalMinor / 100;

    const sessionData: CheckoutSession = {
      userId,
      cart: resolvedCart,
      sellers: sellerData,
      totalAmount,
      // What the buyer pays for goods: the commission and the minimum order are taken on this, not on
      // `totalAmount`, which carries the delivery figure too. Stored rather than re-derived at the
      // charge, because a subtraction there is the same mistake inverted.
      goodsTotal,
      // Stored so the total check at payment time compares against the same figure the buyer was
      // shown, rather than re-reading a zone table an admin may have edited since.
      shippingTotalMinor,
      shippingAddressId: selectedAddressId || null,
      coupon: validatedCoupon,
      // The cap on sliding is measured from here, not from the last read.
      startedAt: new Date().toISOString(),
    };

    // One pending_payment order per shop, so the webhook only has to update a
    // status and never silently drops a paid order when the Redis session
    // expires.

    // Holding the stock and creating every order is one transaction. Reserved
    // units with no order behind them are invisible to the abandonment cron,
    // so a half-created session would hold stock forever. A failure in the
    // second shop now takes the first shop's order and the whole reservation
    // with it, and the buyer gets a clean 409 or 500 instead of a session that
    // exists in pieces.
    //
    // Two buyers on a hot product collide on the same product document, and
    // Mongo answers that with a transient write conflict rather than a lost
    // update. The loser retries: the same cart either gets its hold or finds
    // the stock gone, which is the 409 the buyer can act on.
    // Load-bearing for the coupon limit, not only for stock. The conditional
    // update in claimCouponForCheckout decides who gets the last use, but two
    // checkouts that reach it together collide on the usage document and Mongo
    // answers with a write conflict. This retry is what turns that conflict into
    // an answer the buyer can act on: without it the loser gets a 500 instead of
    // the 409. Removing it cannot hand out a second use - the condition still
    // refuses - so the failure direction holds either way; only the shape of the
    // failure changes.
    // What can be retried, and what cannot.
    //
    // A duplicate key used to be retried here as a matter of course. That was true while stock
    // was the only unique row in this transaction, and it stopped being true when the order
    // number joined it: a duplicate on that index means the counter and the orders disagree,
    // which no number of attempts clears. It is recognised where the row is written: the loop above
    // creates each order with `tx.orders.create` and reads the duplicate in the catch beside it,
    // `if (isOrderNumberDuplicateKey(error)) throw new OrderNumberFaultError(error);`, so it arrives
    // here as OrderNumberFaultError. (This said "createOrderRow", a function that is not in the
    // tree.)
    //
    // The blanket P2002 arm is gone rather than narrowed. An unidentified duplicate is not
    // evidence of contention - the stock race names itself (stock-reservation.ts throws
    // ReservationRaceError), real exhaustion is a ValidationError, and the coupon claim answers
    // its own collisions - so an unnamed one is a defect, and it is answered once as a 500 that
    // somebody will read instead of ten times as "busy" that nobody will.

    // The coupon row is read before the transaction, and the buyer's allowance
    // document is created before it too. An insert inside a MongoDB transaction
    // aborts the transaction when it collides, and the insert is the one write
    // the per-user limit cannot do without: two checkouts that both see no
    // document each insert their own and both are allowed. Out here a duplicate
    // key is an ordinary error, so the document exists before anyone races on it
    // and the transaction only ever does the conditional update.
    const couponForCheckout =
      validatedCoupon?.code && validatedCoupon.discountAmount > 0
        ? await prisma.discount_codes.findUnique({
            where: { discountCode: validatedCoupon.code },
            select: {
              id: true,
              perUserLimit: true,
              maxUses: true,
              usedCount: true,
            },
          })
        : null;
    if (couponForCheckout) {
      await ensureCouponUsageDocument({
        prisma,
        couponId: couponForCheckout.id,
        userId,
        perUserLimit: couponForCheckout.perUserLimit,
      });
    }

    const placeOrders = async () =>
      prisma.$transaction(
        async (tx) => {
          // The buyer's own units move with them: transferring the hold means
          // the counter never gives them back, so nothing can take them in the
          // gap and the reserve below only covers what the cart added.
          if (existingSessionId && closeReplacedSession) {
            await transferHeldRows(tx, existingSessionId, sessionId, resolvedCart);
          }
          await reserveCartStock(tx, resolvedCart, sessionId);

          // A use of the coupon is held from here, not from the moment the money
          // arrives. The per-user limit used to be checked only against
          // redemptions, which are written at payment, so two tabs could both
          // pass the check and both keep the discount. The claim is written in
          // this transaction so a refused checkout leaves no stock, no order and
          // no claim behind, and the idempotent upsert makes a retry of the same
          // session refresh its own claim rather than take a second use.
          // A code that resolves but takes nothing off holds no use: the order it
          // would belong to carries no coupon code (the shop's discount is 0), so
          // a claim here would spend the buyer's allowance on a discount that
          // never applied, and keep it spent for the claim's whole life.
          if (couponForCheckout) {
            const claim = await claimCouponForCheckout({
                prisma: tx,
                couponId: couponForCheckout.id,
                userId,
                sessionId,
                // The checkout this one replaces is the buyer's own: its claim
                // is excluded from both counts, and the claim moves to this
                // session inside the same transaction, so a rollback cannot lose
                // the hold the old session still owns.
                replacedSessionId: existingSessionId,
                perUserLimit: couponForCheckout.perUserLimit,
                maxUses: couponForCheckout.maxUses,
                usedCount: couponForCheckout.usedCount,
                // Held for as long as this checkout can still be paid, not for
                // a fixed window that a long checkout would outlive.
                expiresAt: new Date(Date.now() + MAX_CHECKOUT_MS + CLAIM_GRACE_MS),
              });
            if (!claim.ok) {
              // The claim knows the buyer is out of allowance, not why. The
              // sentence is a question about their redemption rows, so it is
              // asked here rather than guessed from the reason code.
              const refusal =
                claim.reason === "no-user"
                  ? "Sign in to use this coupon."
                  : claim.reason === "per-user"
                    ? await perUserCouponRefusal({
                        prisma: tx,
                        couponId: couponForCheckout.id,
                        userId,
                        perUserLimit: couponForCheckout.perUserLimit,
                      })
                    : "This coupon has been fully used.";
              throw new ValidationError(refusal);
            }
          }

          // The cart was split into these orders before the session was written, and the coupon's
          // share per shop was decided there: the orders' discounts add up to exactly what the
          // session total subtracted, and each order's delivery fee was computed from its own goods
          // after that share. This transaction reads that split rather than recomputing it.
          //
          // The order is the sorted shop list, so a cart of two shops hands out ORD-1042 and
          // ORD-1043 in a fixed order rather than in whatever order a map happened to iterate.
          //
          // One number per order this checkout creates, moved from the sequence in this
          // same transaction (utils/order-number.ts). Inside the transaction on purpose: a
          // checkout that fails after this rolls the move back with it, and the rows below
          // are written with their numbers in the same insert, so an order cannot commit
          // without one.
          //
          // The cost is that every checkout writes one shared document and they serialize on
          // it. Measured against a real replica set with eight checkouts at once
          // (tests/integration/order-number-allocation.spec.ts): three attempts refused one
          // of them, five refused three in another run, ten refused none. That is why this
          // path retries ten times rather than the three it used to.
          const orderNumbers = await allocateOrderNumbers(tx, shopOrders.length);
          let shopIndex = 0;

          for (const shopOrder of shopOrders) {
            const shopId = shopOrder.shopId;
            const shopItems = shopOrder.items;
            const shopDiscount = shopOrder.discount;
            const orderTotal = shopOrder.goodsAfterCoupon;

            // The whole-table replay in utils/order-events-replay.ts decides which rows
            // are the product's by inclusion: a row whose sessionId is a bare UUID is
            // compared, and every other shape is left out as a fixture. A replay given a
            // single orderId compares that row whatever its shape. The inclusion rule is
            // safe only while this is the one place an order row is created and it writes
            // the minted id, so a second create path, or a placeholder here, silently drops
            // real orders out of the nightly comparison. The fix is a field on the row
            // that says which it is; this comment and the spec below are the guard that
            // keeps the current rule safe until then, not the fix.
            // order-session-id-create-site.spec.ts holds this line to that.
            // The promise for this shop's parcel. The pair when both ends are known - this shop's
            // governorate and the destination's - and the destination zone's default when the shop's
            // address names none, with the source recorded either way so a reader can tell an
            // admin's override from the carrier's table from the worst-case seed. The seed is the one
            // number here nobody chose, which is why it is the one that says so on the row.
            // The origin is this shop's governorate, and the override is looked up for THIS shop's
            // pair: an override is a decision about a directed pair, so it cannot be applied from the
            // destination alone. Without the lookup here the override arm is unreachable from the only
            // caller - the order records `pair` with the carrier's days, which is provenance that is
            // accurate about a promise nobody chose.
            const shopFrom = shopGovernorateById.get(shopId) ?? null;
            const shopPromise = deliveryPromiseFor({
              // Both ends are named only when both are known: a fallback zone priced a destination
              // that named no governorate we serve, and a pair nobody can name is not looked up.
              from: shopFrom,
              // The governorate and the fallback days come from the price that priced THIS parcel -
              // the shop's own table or the platform's - because a promise is a property of the zone
              // the fee came from, not of a destination priced by somebody else's.
              to: shopOrder.price.governorateId ?? null,
              zoneDefaultDays: shopOrder.price.zoneDefaultDays,
              overrideDays:
                shopFrom === null || shopOrder.price.governorateId === undefined
                  ? null
                  : (shippingTables.overrides[
                      `${shopFrom}->${shopOrder.price.governorateId}`
                    ] ?? null),
            });

            let placed: any;
            try {
              placed = await tx.orders.create({
              data: {
                userId,
                shopId,
                // The number the buyer reads out, written with the row it belongs to. See
                // prisma/schema.prisma for why it is a label and never a key.
                orderNumber: orderNumbers[shopIndex],

                total: orderTotal,
                status: "pending_payment",
                // The version this row is born at. Written rather than left to the schema
                // default, because a row that arrives without one cannot be pinned by any
                // typed filter (stateVersion is a required Int, so Prisma will not build a
                // null one), and a write that cannot pin a row drops the caller's update
                // with no error anywhere. A create that leaves it out is what the
                // create-site pin reds on (order-state-version-create-site.spec.ts).
                stateVersion: 0,
                sessionId,
                // The abandonment cron uses this instead of createdAt, so a
                // buyer who keeps the checkout page open keeps their hold.
                checkoutExpiresAt: new Date(Date.now() + RESERVATION_MS),
                deliveryStatus: "Ordered",
                // Written as null so the field exists; the review rules also
                // accept it absent for orders created before this.
                deliveryDisputedAt: null,
                refundStatus: null,
                shippingAddressId: selectedAddressId || null,
                shippingAddressSnapshot,
                // What delivery cost this order, copied rather than joined. A zone's price is an
                // editable business figure; an order placed at one price must not re-price itself
                // because somebody edited the zone afterwards, and the same is true of the promise.
                // Null on an order placed before delivery was priced - which reads as "not priced",
                // never as free.
                shippingFeeMinor: shopOrder.shippingFeeMinor,
                shippingZoneKey: shopOrder.price.zoneKey,
                promisedDeliveryDays: shopPromise.days,
                promisedDeliveryService: shopPromise.service,
                promisedDeliverySource: shopPromise.source,
                couponCode: shopDiscount > 0 ? validatedCoupon!.code : null,
                // Row 1357: the terms as they were, beside the code and the amount. Without it a
                // screen can only read the coupon row, which is the code's terms today.
                couponSnapshot: shopDiscount > 0 && validatedCoupon ? (validatedCoupon.terms as any) : null,
                discountAmount: shopDiscount,
                items: {
                  create: shopItems.map((item) => ({
                    productId: item.id,
                    quantity: item.quantity,
                    price: item.sale_price,
                    selectedOptions:
                      item.selectedOptions as Prisma.InputJsonValue,
                    personalizationData: item.personalizationData || null,
                    // Recorded so a line can be told from its sibling size,
                    // and so the cart clearing below can find the exact line
                    // that was bought.
                    variantKey: item.variantKey || null,
                  })),
                },
              },
              });
            } catch (error) {
              // The only place the duplicate can be read as the order's: the row, the collection
              // and the index are all named here. Anything else is rethrown untouched.
              if (isOrderNumberDuplicateKey(error)) throw new OrderNumberFaultError(error);
              throw error;
            }
            // The row is born carrying its first state, written by the create
            // above. The placement event is what makes that state the log's answer
            // too, and it is written in the same transaction, so an order cannot
            // exist in the log as anything other than what was created.
            shopIndex += 1;
            await recordOrderEventOnly(tx, {
              orderId: placed.id,
              kind: "order_placed",
              actorType: "buyer",
              actorId: userId,
              discriminator: "checkout",
              data: { shopId, totalMinor: Math.round(orderTotal * 100) },
            });
          }
        },
        // The interactive-transaction default is 5s, which a cart of several
        // shops plus the conditional product writes can approach on a loaded
        // database. Nothing in here talks to Stripe or Redis.
        { maxWait: 5000, timeout: 15000 },
      );

    for (let attempt = 0; ; attempt++) {
      try {
        await placeOrders();
        break;
      } catch (error) {
        if (error instanceof ValidationError) {
          return res
            .status(409)
            .json({ success: false, message: error.message });
        }
        if (error instanceof OrderNumberFaultError) {
          // A fault, not a busy moment, and the buyer is told which one this was. Nothing was
          // written: the duplicate aborted the transaction, so the sequence did not move and no
          // order exists. The log carries the index name, because whoever fixes this needs to
          // know which index refused and that the counter and the orders disagree.
          console.error(
            "Checkout " +
              sessionId +
              " could not be created: the order-number index (" +
              orderNumberIndexName() +
              ") refused a duplicate number, which the allocator cannot produce. No order was placed and the sequence did not advance. The counter and the orders disagree, so this needs a person.",
          );
          return res.status(409).json({
            success: false,
            message: ORDER_NUMBER_FAULT_SENTENCE,
          });
        }
        if (isWriteConflict(error)) {
          // Ten attempts rather than three, because this transaction now writes one more
          // shared document than it used to: the order-number counter, which every checkout
          // in the platform moves (utils/order-number.ts). Two checkouts of different carts
          // that used to have nothing in common can now collide on it, so the retry budget
          // has to cover a collision that says nothing about stock.
          //
          // The number is measured, not guessed: against a real replica set
          // (tests/integration/order-number-allocation.spec.ts) eight checkouts at once with
          // three attempts refused one of them, with five refused three in another run, and
          // with ten refused none - the whole burst settled in about a second. A buyer pays
          // this only when something collided, and the pauses grow by 25 ms.
          if (attempt < 9) {
            // A competing transaction holds the document for its whole
            // length, so a few immediate retries can all lose to one long
            // checkout. A short, growing pause gives the other side time to
            // finish instead of handing the buyer a 409 it did not need.
            await new Promise((resolve) =>
              setTimeout(resolve, 25 * (attempt + 1)),
            );
            continue;
          }
          // Still colliding after ten tries. The buyer is told the truth this
          // transaction can establish - the checkout is contended right now - rather
          // than that somebody else is buying the same item: since the counter joined
          // this transaction, the document that collided may be the number sequence,
          // which has nothing to do with the item.
          return res.status(409).json({
            success: false,
            message:
              "Checkout is busy right now. Please try again in a moment.",
          });
        }
        throw error;
      }
    }

    // The old session is closed only now, with the new hold committed. Closing
    // it first handed its units back into the open, another buyer could take
    // them in the gap, and this buyer's own re-checkout then failed on the cart
    // they had just replaced. If anything above failed, this never runs and the
    // old session is still intact for the buyer to resume.
    if (closeReplacedSession) {
      try {
        await closeReplacedSession();
      } catch (error) {
        // Its orders are still pending_payment if the claim failed, so the cron
        // closes them at the end of their window: nothing is stranded.
        console.error(
          `Could not close the replaced session of checkout ${sessionId}:`,
          error,
        );
      }
    }

    // The session is written only after the commit. If Redis will not take it,
    // the orders and the reservation exist but no checkout can resume them, so
    // both are given back here instead of waiting for the cron: a Redis outage
    // must not leave units held.
    try {
      await redis.setex(
        `payment-session:${sessionId}`,
        RESERVATION_MINUTES * 60,
        JSON.stringify(sessionData),
      );
      await redis.setex(userSessionKey, RESERVATION_MINUTES * 60, sessionId);
    } catch (error) {
      console.error(
        `Could not store payment session ${sessionId}; closing its orders and releasing its reservation:`,
        error,
      );
      // The recovery email is stamped but the status is left alone. Closing
      // the orders here would make the cron a dead end: the cron only looks at
      // pending_payment, so a failed release below would leave the units held
      // forever. Left pending_payment, job 1 still abandons them and releases
      // their rows when the window runs out, and job 2 skips the email because
      // of this stamp.
      // Not a stamped order. This state is unreachable today: createPaymentSession
      // mints the session id and creates these orders in the same transaction, so
      // none of them can already carry the stamp, and the recovery mail could not
      // fire for a stamped order anyway - job 1 skips stamped orders and job 2
      // only mails abandoned ones. The guard is here so this write follows the
      // same rule as the sweep and the replaced-session claim instead of relying
      // on that reachability: the one path where it would bite is a person
      // clearing a stamp back to null later.
      //
      // The count is read and a zero is recorded, not repaired. Nothing below
      // answers differently when it fires - the buyer is told 500 either way -
      // so this is the record of an assumption that did not hold, and what it
      // buys is the session id: the recovery job cannot tell an unstored
      // session from an abandoned one, and a person reading this line can.
      //
      // The status stays pending_payment on purpose: the cron only looks at
      // pending_payment, so closing the order here would strand its units.
      try {
        const stamped = await prisma.orders.updateMany({
          where: {
            sessionId,
            status: "pending_payment",
            AND: [unset("needsReconciliationAt")],
          },
          data: { recoveryEmailSentAt: new Date(), updatedAt: new Date() },
        });
        if (stamped.count === 0) {
          console.error(
            `No order of unstored session ${sessionId} took the recovery-email stamp; the recovery job may mail this buyer about a checkout that cannot be resumed`,
          );
        }
      } catch (claimError) {
        console.error(
          `Could not suppress the recovery email of unstored session ${sessionId}:`,
          claimError,
        );
      }
      try {
        await releaseReservation({
          sessionId,
          items: resolvedCart.map((item) => ({
            productId: item.id,
            quantity: item.quantity,
          })),
          reason: `session ${sessionId} could not be stored`,
        });
      } catch (releaseError) {
        console.error(
          `Could not release the reservation of unstored session ${sessionId}; the lifecycle cron will:`,
          releaseError,
        );
      }
      // The session could not be stored, so the use it held goes back with its
      // stock: nothing can complete a checkout that cannot be resumed.
      try {
        await releaseCouponClaim({ prisma, sessionId });
      } catch (claimError) {
        console.error(
          "Could not release the coupon claim of unstored session %s; its expiry will:",
          sessionId,
          claimError,
        );
      }
      // A key that landed before the failure would point at a session with no
      // order to claim for its whole window. The user pointer is only cleared
      // when it still points here: a checkout that started in the meantime has
      // already replaced it, and clearing it would leave that session alive
      // but unreachable as "the current one".
      try {
        await redis.del(`payment-session:${sessionId}`);
        const pointer = await redis.get(userSessionKey);
        if (pointer === sessionId) {
          await redis.del(userSessionKey);
        }
      } catch (cleanupError) {
        console.error(
          `Could not clear the keys of unstored session ${sessionId}:`,
          cleanupError,
        );
      }
      return res.status(500).json({
        success: false,
        message: "Could not start checkout. Please try again.",
      });
    }

    // The check-then-pay race, and what covers it. The intent status is read
    // before anything is closed, and between that read and the claim below the
    // buyer can pay. Two things keep that from losing the money: an intent that
    // is live - succeeded, processing, requires_capture - is never closed here
    // (closeReplacedSession returns before it releases anything), and the claim
    // is conditional on the order still reading pending_payment, so a webhook
    // that landed first wins and this path leaves the order alone.
    //
    // Driven by create-payment-session.spec.ts: "leaves the old order pending
    // when its intent has already been paid", "... when its intent cannot be
    // read", "cancels every intent the replaced session could charge, once
    // each", "keeps the old orders when one of its intents may still charge",
    // and the stale-order sweep cases above.
    //
    // Whatever the pointer says, a buyer has one live checkout. An old
    // checkout whose window ran out (both redis keys expired, the buyer walked
    // away mid-payment) still has payable orders, and a late success on one
    // would complete it next to this new session: a double charge. So this
    // buyer's stale pending orders are closed and their intents cancelled
    // here, found by user, not by pointer.
    //
    // Only orders past their checkout window are touched. An order still
    // inside its window belongs to a checkout that may be open in another tab
    // and mid-payment, and closing it would kill a live purchase. The window
    // (checkoutExpiresAt, slid forward on every session read, falling back to
    // the reservation window for orders written before it existed) is the same
    // rule the abandonment cron applies. An intent that is already moving
    // money is skipped for the same reason: the webhook owns those orders.
    //
    // This runs after the new session is written and the pointer is set, and
    // it skips the new session's own orders. Closing the old checkout first
    // would leave the buyer with none when the new one then fails (out of
    // stock, a price change): the old orders would already be abandoned and
    // their stock released. With this order, a payment that lands on an old
    // intent after the pointer moved is refunded by the webhook, because it
    // sees pending orders and a newer live session.
    //
    // A sweep failure is logged, not raised: the checkout the buyer just
    // started is already valid, and the cron still closes the old orders.
    try {
      const staleCutoff = new Date(Date.now() - RESERVATION_MS);
      // Found by both types the owner column holds: a stale pending order keyed as a string was
      // never swept, and a late success on it completes a checkout next to the new one - the double
      // charge this sweep exists to prevent. The arm goes into `AND`, so the window `OR` below
      // still decides which of this buyer's orders count as stale.
      // Its own failure handling, because this read is the one thing in the sweep that can fail
      // without the sweep being wrong to run. A raw-read failure used to reach the block's outer
      // catch and skip the sweep entirely - where before this arm existed the sweep ran typed-only
      // and did part of its work. A sweep that does some of its work beats one that silently does
      // none, so a failure here falls back to the typed-only where the block had before the arm.
      //
      // Both facts belong in one sentence for a reader at 3am: the read failed, and the sweep then
      // covered less - rows whose owner id is a string, which a typed filter cannot match.
      let staleStringKeyedIds: string[] = [];
      try {
        staleStringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", userId);
      } catch (readError) {
        logger.error(
          `payment session ${sessionId}: the string-keyed order read failed, so this buyer's stale sweep ran typed-only and left the string-keyed arm out of it (${String((readError as any)?.message ?? readError)})`,
        );
      }
      // The where is held in a local and the scope is applied to it, the way the seller surfaces
      // call the shopId scope - and not only for style. `optional-field-equality-scan` walks where
      // clauses, and a where passed straight into a helper is an argument to it rather than a where:
      // this clause stopped being visible to that scan when it moved inside the call, which made its
      // exemption stale and would have left a new bare equality here unseen. The object stays a
      // where, and the both-types arm goes into its AND.
      const staleWhere = {
        status: "pending_payment",
        sessionId: { not: sessionId },
        OR: [
          { checkoutExpiresAt: { lt: new Date() } },
          // Orders written before the sliding window existed carry no expiry.
          { AND: [unset("checkoutExpiresAt")], createdAt: { lt: staleCutoff } },
        ],
      };
      withBothTypeScope(staleWhere, "userId", userId, staleStringKeyedIds);
      const stalePending = await prisma.orders.findMany({
        where: staleWhere,
        select: {
          id: true,
          sessionId: true,
          paymentIntentId: true,
          items: { select: { productId: true, quantity: true } },
        },
        take: 50,
      });
      // Intent id to the order it belongs to, so a failed cancel can name the
      // order the retry marker lives on.
      const staleIntents = new Map<string, string>();
      const staleSessions = new Set<string>();
      for (const stale of stalePending) {
        if (stale.paymentIntentId) {
          try {
            const intent = await stripe.paymentIntents.retrieve(stale.paymentIntentId);
            if (LIVE_INTENT_STATUSES.has(intent.status)) {
              // Money is moving or has moved: the webhook owns this order.
              continue;
            }
          } catch (intentError) {
            // Stripe unreachable: leave it pending rather than close an order
            // that may already be paid.
            console.error(
              `Could not check payment intent ${stale.paymentIntentId} of stale order ${stale.id}; leaving it pending:`,
              intentError,
            );
            continue;
          }
        }
        const claimed = await withOrderEvent(
          prisma,
          {
            orderId: stale.id,
            kind: "payment_abandoned",
            actorType: "system",
            discriminator: "stale-session-sweep",
            data: { reason: "the checkout window ran out with no live payment" },
          },
          {
          // Not an order the reconciliation has stamped. The stamp leaves the
          // status it read, so a stamped order can still read pending_payment
          // here, and abandoning it does two things that are wrong for a buyer
          // whose money already went through: the order goes to abandoned
          // holding a succeeded intent, which the intent sweep then cancels and
          // queues a refund for an hour later, and it writes recoveryEmailSentAt,
          // suppressing the recovery email for a buyer who is still checking out.
          // The release this path would also make is a no-op for a tracked
          // session - releaseHeldRow claims the row out of "held" and a second
          // caller finds nothing - and a session with no reservation rows
          // releases nothing at all, so neither shape can take another buyer's
          // units.
          where: {
            id: stale.id,
            status: "pending_payment",
            AND: [unset("needsReconciliationAt")],
          },
          data: {
            status: "abandoned",
            updatedAt: new Date(),
            recoveryEmailSentAt: new Date(),
          },
        });
        if (claimed.count !== 1) continue;
        if (stale.paymentIntentId) staleIntents.set(stale.paymentIntentId, stale.id);
        if (stale.sessionId) staleSessions.add(stale.sessionId);
        await releaseReservation({
          sessionId: stale.sessionId,
          items: stale.items,
          reason: `session ${stale.sessionId} replaced (its window ran out)`,
        });
      }
      for (const [intentId, orderId] of staleIntents) {
        try {
          await stripe.paymentIntents.cancel(intentId);
        } catch (error) {
          // The order keeps its intent id, and that is the marker the
          // abandonment job's intent sweep reads every 15 minutes: it retries
          // the cancel and clears the id once the intent is dead.
          console.error(
            `Could not cancel payment intent ${intentId} of stale order ${orderId}; the intent sweep will retry:`,
            error,
          );
        }
      }
      // The old checkout page still holds its session id. Without this its
      // verify call loads a session whose orders are now abandoned, so the
      // page looks live and paying it does nothing. Cleared here so it reads
      // as expired instead.
      for (const staleSessionId of staleSessions) {
        try {
          await releaseCouponClaim({ prisma, sessionId: staleSessionId });
        } catch (error) {
          console.error(
            "Could not release the coupon claim of the replaced session %s; its expiry will:",
            staleSessionId,
            error,
          );
        }
        try {
          await redis.del(`payment-session:${staleSessionId}`);
        } catch (error) {
          console.error(
            `Could not clear the stored session ${staleSessionId} of a replaced checkout:`,
            error,
          );
        }
      }
    } catch (error) {
      console.error(
        `Could not close the replaced checkouts of user ${userId} after session ${sessionId} was stored; the lifecycle cron will:`,
        error,
      );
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
      return sendApiError(res, 400, MONEY_REFUSALS.checkoutNotIdentifiedOnVerify);
    }
    const userId = (req as any).user?.id as string | undefined;
    const sessionKey = `payment-session:${sessionId}`;
    const sessionData = await redis.get(sessionKey);
    if (!sessionData) {
      // No user id, no order to look at. The answer has to be the generic one
      // rather than an unscoped lookup: an empty string in the filter is a
      // Malformed ObjectID, and dropping the field would widen the read to
      // every buyer's orders.
      if (!userId) {
        return res.status(404).json({
          status: "error",
          message: SESSION_GONE_MESSAGE,
          code: "checkout_session_gone",
        });
      }
      return await sendSessionGone(res, sessionId, userId);
    }

    const session = JSON.parse(sessionData);
    // Unreachable behind the route: /verify-payment-session sits behind
    // isAuthenticated + hasUserAccount, and isAuthenticated sets req.user.id
    // from the token, so userId is always a string by the time a request gets
    // here. Kept for two reasons: it narrows the type for the calls below, which
    // is why nothing below needs a non-null assertion, and a direct call with no
    // user id and a stored session would otherwise fall through this check and
    // hand the session object back.
    if (!userId || session.userId !== userId) {
      return sendApiError(res, 403, MONEY_REFUSALS.checkoutOtherAccount);
    }

    // A stored session the page cannot render is answered as a session that is
    // gone, not handed over for the client to discover. The client used to be
    // the only validator: it threw on a session with no sellers or no total, and
    // a throw carries no response data, so the page reported a failed payment for
    // a payment that was never attempted and a provider that was never called.
    // The buyer's only move is to start again, which is what this code says.
    if (
      !Array.isArray((session as any).sellers) ||
      (session as any).sellers.length === 0 ||
      (session as any).totalAmount === undefined ||
      (session as any).totalAmount === null
    ) {
      return await sendSessionGone(res, sessionId, userId);
    }

    const window = await slideCheckoutWindow(sessionId, session);
    if (!window.ok) {
      // Past the cap the session is over, so it is cleared here instead of
      // letting the buyer fill in a payment form for it. A window that could
      // not be held keeps its session: the failure is transient, and the same
      // page can ask again.
      if (window.reason === "expired") {
        await redis.del(sessionKey);
      }
      return await sendCheckoutNotHeld(res, window.reason, sessionId, userId);
    }

    return res.status(200).json({
      success: true,
      session,
    });
  } catch (error) {
    return next(error);
  }
};

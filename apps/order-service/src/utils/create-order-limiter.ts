import type { Request, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";

// Row 191, the order-service half.
//
// POST /api/create-order is the Stripe webhook, and it is the only path by which
// a paid order is ever created: stripe.webhooks.constructEvent lives in
// createOrder and nothing else calls it. So a 429 here is not one lost delivery.
// Stripe counts failed deliveries, and an endpoint it disables stops creating
// orders altogether - buyers pay and no order exists. That is worse than any
// flood this limiter could stop, which is why signature-bearing requests are
// skipped outright instead of being given a high ceiling.
//
// Do not remove that skip to "complete" the limiter. A forged signature still
// reaches constructEvent, which rejects it with 400 before any database access
// (orders.ts:141-148), so a bogus delivery costs an HMAC and a buffered body and
// nothing else.
//
// Until the gateway's per-IP limiter on /order/api/create-order lands (#515), this
// is the only limiter on the path, and it leaves a flood that sets any
// stripe-signature value uncounted. That is the trade: a 429 on a Stripe retry can
// get the endpoint disabled, and an endpoint Stripe disables takes ordering down.
// Once #515 is in, the gateway is the volume backstop - per IP, header-blind, at a
// ceiling far above any rate one merchant's account produces - and this stays the
// control on the unsigned path.
//
// What this counts is the unsigned path - anything arriving without a
// stripe-signature header - per address. That is also what CodeQL's
// js/missing-rate-limiting asks for on this handler.

export const CREATE_ORDER_WINDOW_MS = 60 * 1000;

// Environments override the ceiling with RATE_LIMIT_CREATE_ORDER_ANON_MAX
// instead of the code masking their 429s.
export const createOrderAnonMax = () => {
  const v = parseInt(process.env.RATE_LIMIT_CREATE_ORDER_ANON_MAX || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 30;
};

export const createOrderLimiter = (max = createOrderAnonMax()) => {
  const message = "Too many requests to the order webhook.";

  return rateLimit({
    windowMs: CREATE_ORDER_WINDOW_MS,
    max,
    // One counter across replicas; the default in-memory store would give each
    // instance its own full allowance.
    store: new RedisRateLimitStore("create-order-anon"),
    standardHeaders: true,
    legacyHeaders: false,
    // Signature-bearing deliveries are Stripe's, never a browser's, and must
    // never be refused here. See the comment above.
    skip: (req: Request) => Boolean(req.headers["stripe-signature"]),
    keyGenerator: (req: Request) => {
      // The prefix keeps these counters apart from any other limiter's, and
      // ipKeyGenerator folds IPv6 to its /56 so a client cannot rotate inside
      // its own block to dodge the limit.
      return `anon:${ipKeyGenerator(req.ip || req.socket.remoteAddress || "anonymous")}`;
    },
    handler: (req: Request, res: Response) => {
      const retryAfter = Math.ceil(CREATE_ORDER_WINDOW_MS / 1000);
      res.set({
        "Retry-After": retryAfter.toString(),
        "X-RateLimit-Limit": max.toString(),
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": new Date(Date.now() + CREATE_ORDER_WINDOW_MS).toISOString(),
      });
      res.status(429).json({
        status: "error",
        message,
        code: "rate_limited",
      });
    },
  });
};

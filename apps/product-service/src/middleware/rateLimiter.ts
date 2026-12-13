import { Request, Response } from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";

// Row 140. These limiters were a hand-rolled Map in this process, keyed
// `ip:User-Agent`. Two things were wrong with that and both made the ceiling
// optional:
//
// - The key included a header the caller writes. Rotating the User-Agent string
//   gave a fresh bucket on every request, so a script had no ceiling at all.
// - The Map lived in one process, so N replicas each allowed the full limit and
//   a restart forgot every count.
//
// The store is the Redis-backed one the rest of the platform uses, so replicas
// share a count, and the key is the client address only. The address comes from
// `trust proxy` (see parseTrustProxy in the service main), which is what decides
// whether an x-forwarded-for header is believed at all.
interface RateLimitOptions {
  // The Redis counter this limiter owns. One per limiter, so two routes cannot
  // spend each other's allowance.
  name: string;
  windowMs: number;
  maxRequests: number;
  message?: string;
  skipSuccessfulRequests?: boolean;
}

export const createRateLimiter = (options: RateLimitOptions) => {
  const {
    name,
    windowMs,
    maxRequests,
    message = 'Too many requests, please try again later.',
    skipSuccessfulRequests = false,
  } = options;

  return rateLimit({
    windowMs,
    max: maxRequests,
    skipSuccessfulRequests,
    store: new RedisRateLimitStore(name),
    standardHeaders: true,
    legacyHeaders: false,
    // The address, never a header the caller chooses. ipKeyGenerator folds IPv6
    // to its /56 so a client cannot rotate inside its own block.
    keyGenerator: (req: Request) =>
      ipKeyGenerator(req.ip || req.socket?.remoteAddress || "anonymous"),
    handler: (req: Request, res: Response) => {
      const retryAfter = Math.ceil(windowMs / 1000);
      res.set({
        'X-RateLimit-Limit': maxRequests.toString(),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': new Date(Date.now() + windowMs).toISOString(),
        'Retry-After': retryAfter.toString(),
      });
      res.status(429).json({
        status: "error",
        message,
        code: "rate_limited",
      });
    },
  });
};

export const searchRateLimiter = createRateLimiter({
  name: "product-search",
  windowMs: 60 * 1000,
  maxRequests: 100,
  message: 'Too many search requests. Please wait a moment before searching again.',
  skipSuccessfulRequests: true
});

export const suggestionsRateLimiter = createRateLimiter({
  name: "product-suggestions",
  windowMs: 60 * 1000,
  maxRequests: 200,
  message: 'Too many suggestion requests. Please slow down your typing.',
  skipSuccessfulRequests: true
});

export const filtersRateLimiter = createRateLimiter({
  name: "product-filters",
  windowMs: 5 * 60 * 1000,
  maxRequests: 50,
  message: 'Too many filter requests. Please wait before requesting filters again.'
});

// popular searches load on every page, so they get their own, larger allowance.
// RATE_LIMIT_POPULAR_SEARCHES_MAX overrides it for CI, where one browser IP walks
// dozens of pages a minute (a 429 here failed the UI flows on a fast runner).
const popularMaxFromEnv = (() => {
  const v = parseInt(process.env.RATE_LIMIT_POPULAR_SEARCHES_MAX || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 120;
})();

export const popularSearchesRateLimiter = createRateLimiter({
  name: "product-popular-searches",
  windowMs: 60 * 1000,
  maxRequests: popularMaxFromEnv,
  message: 'Too many requests. Please wait a moment and try again.',
});

/** Applies to all product-service HTTP traffic (direct :6002 access). */
// Default is the production limit; environments (CI, staging) override with
// RATE_LIMIT_PRODUCT_SERVICE_MAX instead of the tests masking their 429s.
const maxFromEnv = (() => {
  const v = parseInt(process.env.RATE_LIMIT_PRODUCT_SERVICE_MAX || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 200;
})();

// A review is written once and changed a handful of times inside its window, so the ceiling
// this needs to be is a script's, not a person's. All three review writes share this counter:
// create, update and delete each call recalculateProductRating afterwards, so the
// delete-then-create pair that changes a review spends one allowance rather than two, and no
// review write is left on the edge limiter alone. The wider set of state-changing routes with
// no limiter of their own is LIMITER_BASELINE in scripts/check-route-guards.js, which is its
// own row and not something this limiter widens.
export const reviewWriteRateLimiter = createRateLimiter({
  name: "product-review-write",
  windowMs: 10 * 60 * 1000,
  maxRequests: 20,
  message: "Too many review changes. Please wait a few minutes and try again.",
});

export const globalRateLimiter = createRateLimiter({
  name: "product-service",
  windowMs: 60 * 1000,
  maxRequests: maxFromEnv,
  message: 'Too many requests. Please try again later.',
});

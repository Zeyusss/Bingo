import { Request, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";

// The blog routes are the only authenticated surface in this service, and until
// now nothing in the service limited them. The gateway does apply its API limit
// to /blogs, but that limit is shared with every other proxied service and the
// service itself had no ceiling, so a request that reached it directly - the
// internal-token check aside - was counted nowhere.
//
// This is the same limiter the other services carry (product-service's
// createRateLimiter), not a second pattern: Redis-backed so replicas share one
// count, keyed on the client address only, and it reads `trust proxy` from the
// service main so the address is the caller's rather than the gateway's.
interface RateLimitOptions {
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
    message = "Too many requests, please try again later.",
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
        "X-RateLimit-Limit": maxRequests.toString(),
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": new Date(Date.now() + windowMs).toISOString(),
        "Retry-After": retryAfter.toString(),
      });
      res.status(429).json({
        status: "error",
        message,
        code: "rate_limited",
      });
    },
  });
};

// One allowance for the authenticated blog surface: reading your own posts and
// writing one are the same order of work for this service, and a single bucket
// keeps the rule easy to reason about. RATE_LIMIT_BLOG_MAX overrides it for CI,
// where one runner IP walks dozens of pages a minute.
//
// The default stays above the gateway's apiLimiter on /blogs (200 a minute): the
// service must never be the tighter of the two, or it answers 429 to traffic the
// gateway let through, and all 18 routes share this one bucket.
const maxFromEnv = (() => {
  const v = parseInt(process.env.RATE_LIMIT_BLOG_MAX || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 240;
})();

export const blogAuthenticatedRateLimiter = createRateLimiter({
  name: "blog-authenticated",
  windowMs: 60 * 1000,
  maxRequests: maxFromEnv,
  message: "Too many blog requests. Please wait a moment before trying again.",
});

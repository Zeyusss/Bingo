import { Request, Response } from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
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
// The default stays above the gateway's apiLimiter on /blogs (200 a minute), so
// this limiter can never be the binding control for traffic that comes through
// the gateway. What it covers is traffic that reaches this service directly,
// which needs the internal token - a backstop for a bypassed or leaked gateway,
// not a live control. The number is chosen never to fire.
//
// One address is one bucket for all 18 authenticated routes, so a busy office or
// a campus NAT shares it; 240 a minute is generous for reading your own posts.
// Per-user would be the better key, but the limiter is the first handler on every
// route on purpose, so it counts unauthenticated hits too - moving it behind the
// auth guard would put it behind the thing it protects.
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

// Row 377: the first public read in this service that takes a page number, so the
// first whose cost grows with what a caller asks for rather than with the size of
// one row. Same factory and same key as the authenticated limiter - the client
// address, IPv6 folded to its /56, counted in Redis so replicas share one bucket -
// with a lower ceiling, because a reader paging comments does not need 240 a
// minute and an anonymous caller has no session to answer to. The two older public
// reads are still unlimited; that gap is filed as its own row rather than fixed
// here in a way that would leave the rule depending on which route you land on.
const maxPublicFromEnv = (() => {
  const v = parseInt(process.env.RATE_LIMIT_BLOG_PUBLIC_MAX || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 60;
})();

export const blogPublicRateLimiter = createRateLimiter({
  name: "blog-public",
  windowMs: 60 * 1000,
  maxRequests: maxPublicFromEnv,
  message: "Too many comment requests. Please wait a moment before trying again.",
});

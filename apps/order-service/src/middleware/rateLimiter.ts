import { Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import redis from '@packages/libs/redis';
import { RedisRateLimitStore } from '@packages/libs/redis/rate-limit-store';
import { createLogger } from '@packages/libs/logs/structured-logger';

const logger = createLogger('order-service');

interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  message?: string;
  name?: string;
  /**
   * Key the bucket on the signed-in account instead of the client IP.
   *
   * The IP is the right key for an anonymous route, where it is all there is.
   * On an authenticated route it is the wrong one twice over: every buyer behind
   * one carrier NAT shares a bucket, and one signed-in account gets a fresh
   * bucket by changing network. Requires the route to sit behind isAuthenticated.
   */
  byUser?: boolean;
}

/**
 * Redis-backed fixed-window limiter. The in-memory Map this replaces counted
 * per process (so N replicas allowed N times the limit) and keyed by
 * IP + User-Agent, so rotating the User-Agent got a fresh bucket on every
 * request - the coupon-guessing limit was no limit at all. The key is the
 * client IP alone now, shared by every replica.
 *
 * Fail-open like the gateway store: when Redis is down the request goes
 * through and the error is logged.
 */
export const createRateLimiter = (options: RateLimitOptions) => {
  const {
    windowMs,
    maxRequests,
    message = 'Too many requests, please try again later.',
    name = 'default',
    byUser = false,
  } = options;

  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = req.ip || req.socket.remoteAddress || 'unknown';
      const userId = byUser ? (req as any).user?.id : undefined;
      const key = userId
        ? `ratelimit:order-${name}:user-${userId}`
        : `ratelimit:order-${name}:${clientId}`;

      const count = await redis.incr(key);
      if (count === 1) {
        await redis.pexpire(key, windowMs);
      }
      let ttl = await redis.pttl(key);
      if (ttl < 0) {
        await redis.pexpire(key, windowMs);
        ttl = windowMs;
      }
      const resetTimeSeconds = Math.ceil(ttl / 1000);

      if (count > maxRequests) {
        res.set({
          'X-RateLimit-Limit': maxRequests.toString(),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': Math.ceil((Date.now() + ttl) / 1000).toString(),
          'Retry-After': resetTimeSeconds.toString(),
        });
        return res.status(429).json({
          success: false,
          message,
          retryAfter: resetTimeSeconds,
        });
      }

      res.set({
        'X-RateLimit-Limit': maxRequests.toString(),
        'X-RateLimit-Remaining': Math.max(0, maxRequests - count).toString(),
        'X-RateLimit-Reset': Math.ceil((Date.now() + ttl) / 1000).toString(),
      });

      return next();
    } catch (error) {
      logger.warning(`Rate limiter error, allowing request: ${error}`);
      return next();
    }
  };
};

// Strict limiter for coupon validation endpoints: guessing codes costs one
// request per try, and the limit is what makes that uneconomical.
// The buyer's coupon checks. Per account, not per address: the cart page
// re-checks a stored coupon whenever the cart changes, so an active buyer would
// otherwise spend a bucket shared with everyone behind the same NAT - and the
// 429 would land on a discount they are entitled to. Twenty in fifteen minutes
// still leaves coupon guessing nowhere: a code is eight characters.
export const couponRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  maxRequests: 20,
  message: 'Too many coupon attempts. Please wait 15 minutes before trying again.',
  name: 'coupon',
  byUser: true,
});

// The buyer's case routes: asking for help, opening a case, reading one. Per
// account, so a shared address is not one bucket, and generous enough that a
// person describing three broken orders is nowhere near it.
export const caseBuyerRateLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  maxRequests: 30,
  message: 'Too many case requests. Please wait an hour before trying again.',
  name: 'case-buyer',
  byUser: true,
});

// The admin's refund queue, as a direct express-rate-limit instance.
//
// It is the same limiter as caseAdminRateLimiter below - the same window, the
// same 20 per minute, the same per-account key, and deliberately the same Redis
// key prefix and key shape, so the two share one bucket: an admin working cases
// and an admin paging the refund queue spend the same allowance. It is written
// with express-rate-limit directly because static analysis only recognises that
// shape; the hand-rolled limiter next to it reads as no limiter at all, and a
// dismissal would hide a real one the day someone writes a route without it.
export const refundQueueAdminRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  store: new RedisRateLimitStore('order-case-admin'),
  standardHeaders: true,
  legacyHeaders: false,
  // After isAuthenticated, so the account is what is counted, not the address.
  keyGenerator: (req: any) => `user-${(req as any).user?.id ?? req.ip ?? 'unknown'}`,
  message: {
    success: false,
    message: 'Too many case actions. Please wait a minute before trying again.',
    retryAfter: 60,
  },
});

// The admin's case routes, including the two that move money: a decision and a
// cash settlement each reach a payment provider, and an authenticated loop must
// not be able to hammer them. Per admin account, because that is who is looping.
export const caseAdminRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 20,
  message: 'Too many case actions. Please wait a minute before trying again.',
  name: 'case-admin',
  byUser: true,
});

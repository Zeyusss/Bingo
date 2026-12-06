import { Request, Response, NextFunction } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import redis from '@packages/libs/redis';
import { createLogger } from '@packages/libs/logs/structured-logger';

const logger = createLogger('order-service');

/**
 * What the admin case routes and the admin refund queue share: one Redis prefix,
 * one window, one limit, and one key shape. The two limiters are built in
 * different styles - one through `createRateLimiter`, one through
 * `express-rate-limit` directly in the routes file so static analysis can see it
 * - so without this the "shared bucket" is two copies of the same strings, and
 * editing one copy splits the allowance with the suite still green.
 */
export const ADMIN_CASE_LIMIT = {
  /** The Redis prefix both limiters count under. */
  prefix: 'order-case-admin',
  windowMs: 60 * 1000,
  max: 20,
  /**
   * The key both count on: the signed-in account, after isAuthenticated. The IP
   * fallback goes through express-rate-limit's own ipKeyGenerator, which is what
   * keeps a v6 address from counting as several: a raw `req.ip` there is the same
   * client under every address in its /56.
   */
  key: (req: any) =>
    `user-${(req as any).user?.id ?? ipKeyGenerator(String((req as any).ip ?? ''), 56)}`,
};

interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  message?: string;
  /**
   * The Redis prefix this limiter counts under, in full: `order-case-admin`
   * gives `ratelimit:order-case-admin:<key>`. It used to be a `name` that a
   * template wrapped in `ratelimit:order-`, which was a second spelling of the
   * same string and had to agree with whatever an express-rate-limit store was
   * built with.
   */
  prefix?: string;
  /**
   * Key the bucket on the signed-in account instead of the client IP.
   *
   * The IP is the right key for an anonymous route, where it is all there is.
   * On an authenticated route it is the wrong one twice over: every buyer behind
   * one carrier NAT shares a bucket, and one signed-in account gets a fresh
   * bucket by changing network. Requires the route to sit behind isAuthenticated.
   */
  byUser?: boolean;
  /** Override the key the bucket counts on. Used to share one with another limiter. */
  keyGenerator?: (req: any) => string;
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
    prefix = 'order-default',
    byUser = false,
    keyGenerator,
  } = options;

  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = req.ip || req.socket.remoteAddress || 'unknown';
      const userId = byUser ? (req as any).user?.id : undefined;
      // A shared keyGenerator wins: that is how two limiters built differently
      // end up counting on the same Redis key.
      const key = keyGenerator
        ? `ratelimit:${prefix}:${keyGenerator(req)}`
        : userId
          ? `ratelimit:${prefix}:user-${userId}`
          : `ratelimit:${prefix}:${clientId}`;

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
          status: "error",
          message,
          code: "rate_limited",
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
  prefix: 'order-coupon',
  byUser: true,
});

// The buyer's case routes: asking for help, opening a case, reading one. Per
// account, so a shared address is not one bucket, and generous enough that a
// person describing three broken orders is nowhere near it.
export const caseBuyerRateLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  maxRequests: 30,
  message: 'Too many case requests. Please wait an hour before trying again.',
  prefix: 'order-case-buyer',
  byUser: true,
});

// The seller's side of a help request: the list they answer from and the answer
// itself. Per seller account, and as generous as the buyer's - a seller working
// through a morning's requests is nowhere near thirty an hour, and a loop has to
// be stopped before it writes lines into buyers' chats.
export const caseSellerRateLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  maxRequests: 60,
  message: 'Too many help request actions. Please wait an hour before trying again.',
  prefix: 'order-case-seller',
  // Per seller, not per address. byUser reads req.user.id, and a seller's account
  // is on req.seller - isAuthenticated puts a seller token there and never on
  // req.user - so byUser would have fallen back to the client IP: one bucket for
  // every seller behind the same address. The address is only the last resort.
  keyGenerator: (req: any) =>
    req.seller?.id
      ? `seller-${req.seller.id}`
      : `ip-${req.ip || req.socket?.remoteAddress || 'unknown'}`,
});

// The admin's refund queue, as a direct express-rate-limit instance.
//
// The admin refund queue's limiter lives in routes/order.routes.ts, beside the
// routes that use it: static analysis only recognises a limiter constructed in
// the file that registers the route, so importing it from here read as no
// limiter at all.

// The admin's case routes, including the two that move money: a decision and a
// cash settlement each reach a payment provider, and an authenticated loop must
// not be able to hammer them. Per admin account, because that is who is looping.
export const caseAdminRateLimiter = createRateLimiter({
  windowMs: ADMIN_CASE_LIMIT.windowMs,
  maxRequests: ADMIN_CASE_LIMIT.max,
  message: 'Too many case actions. Please wait a minute before trying again.',
  // The prefix and the key both come from ADMIN_CASE_LIMIT, so this limiter and
  // the refund queue's count one allowance instead of one each. No `byUser`: the
  // key generator governs the key, and leaving both would suggest two switches.
  prefix: ADMIN_CASE_LIMIT.prefix,
  keyGenerator: ADMIN_CASE_LIMIT.key,
});

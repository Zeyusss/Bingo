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
/**
 * The ceiling both admin case limiters spend, read from the environment like every other limiter
 * on the platform (`ADMIN_MFA_RATE_LIMIT_MAX`, `RATE_LIMIT_ORDER_PAYMENT_MAX`, the seller read
 * ceilings): an operator working a backlog needs the headroom without a deploy.
 *
 * A value that is not a positive whole number is NOT read as "no limit". A typo or a stray empty
 * string must not remove the ceiling, so an unusable value keeps the production default rather
 * than counting nothing - the failure a configurable limit has to be built against.
 */
const rawMax = (process.env.RATE_LIMIT_ADMIN_CASE_MAX || '').trim();
// Digits only, not `parseInt`: parseInt reads "1e3" as 1 and "5.5" as 5, both positive whole
// numbers, so an operator writing a thousand would get one case action a minute. A value that is
// not plain digits is not read at all and the default stands.
const ADMIN_CASE_MAX = /^[1-9][0-9]*$/.test(rawMax) ? Number(rawMax) : 20;

export const ADMIN_CASE_LIMIT = {
  /** The Redis prefix both limiters count under. */
  prefix: 'order-case-admin',
  windowMs: 60 * 1000,
  max: ADMIN_CASE_MAX,
  /**
   * The case routes' words for a refused request. It lives here, not in the
   * routes file, so the two limiters' messages cannot drift into one another:
   * the refund queue answers in its own words even though it spends the same
   * allowance.
   */
  message: 'Too many case actions. Please wait a minute before trying again.',
  /**
   * The key both count on: the signed-in account, after isAuthenticated. The IP
   * fallback goes through express-rate-limit's own ipKeyGenerator, which is what
   * keeps a v6 address from counting as several: a raw `req.ip` there is the same
   * client under every address in its /56.
   */
  key: (req: any) =>
    `user-${(req as any).user?.id ?? ipKeyGenerator(String((req as any).ip ?? ''), 56)}`,
};

/**
 * The network bucket the three admin reconciliation queue routes carry in front of their guards.
 *
 * Two buckets, two questions: this one bounds unauthenticated load on a route that is about to read
 * the database for whoever asks, and ADMIN_CASE_LIMIT bounds what one signed-in admin can do. They
 * cannot be one bucket, because this one is counted before there is an account to count.
 *
 * 120 a minute is sized for one request per page load and one per action - the queue screen loads
 * once in a useEffect and posts on an action, and the admin query config that does poll runs at ten
 * minutes. If one of those routes ever gains a poll the number has to be re-sized, because a
 * five-second poll across ten open tabs would spend the bucket on idle browsers.
 */
export const ADMIN_CASE_ADDRESS_LIMIT = {
  windowMs: 60 * 1000,
  max: 120,
};

/**
 * The client address, in the one shape that does not count a v6 client as several: ipKeyGenerator
 * collapses an address to its /56, which is the same reason ADMIN_CASE_LIMIT.key uses it for the
 * fallback. Prefixed so a key from this bucket can never be read as one from an account bucket.
 */
export const ADMIN_CASE_ADDRESS_KEY = (req: any) =>
  `ip-${ipKeyGenerator(String((req as any).ip ?? ''), 56)}`;

/**
 * What a refused admin is told. It names the network rather than the account on purpose: the admin
 * who hits this may have their account bucket untouched, so "too many requests" would send them
 * looking at the wrong limit.
 */
export const ADMIN_CASE_ADDRESS_MESSAGE =
  'Too many reconciliation queue requests from this network. Please wait a minute before trying again.';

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
//
// The constants live here and the limiter is built in routes/order.routes.ts,
// beside the routes that register it, in the shape ADMIN_CASE_LIMIT already has:
// static analysis only recognises a limiter constructed in the file that
// registers the route, and the same instance imported from this folder read as
// no limiter at all.
export const CASE_BUYER_LIMIT = {
  prefix: 'order-case-buyer',
  windowMs: 60 * 60 * 1000,
  max: 30,
  message: 'Too many case requests. Please wait an hour before trying again.',
};

// The buyer's case READS: opening a case screen and re-opening it. A read is cheap and frequent,
// and the buyer most likely to reload is the one whose screen is failing - so sharing one bucket
// with the writes meant the person with a problem locked themselves out of the case they had just
// opened for the rest of the hour. Measured on the live counter: a case-screen visit costs three or
// four requests in dev and about two in a production build, and a reload counts again.
//
// 120 an hour is two a minute sustained: far above what reading produces, and still bounded, so a
// page that loops on a failing read is stopped rather than left to spend the gateway's budget.
export const CASE_BUYER_READ_LIMIT = {
  prefix: 'order-case-buyer-read',
  windowMs: 60 * 60 * 1000,
  max: 120,
  message: 'Too many case page loads. Please wait an hour before trying again.',
};

// The seller's side of a help request: the list they answer from and the answer
// itself. Per seller account, and as generous as the buyer's - a seller working
// through a morning's requests is nowhere near sixty an hour, and a loop has to
// be stopped before it writes lines into buyers' chats. Built in the routes file
// for the same reason as the buyer's above.
export const CASE_SELLER_LIMIT = {
  prefix: 'order-case-seller',
  windowMs: 60 * 60 * 1000,
  max: 60,
  message: 'Too many help request actions. Please wait an hour before trying again.',
};

// The admin's read of one case, which is a different shape of traffic from every other
// case route: the order page asks for it on every view, so a person triaging a queue of
// orders spends one per order page rather than one per case action.
//
// It is its own bucket rather than the buyer's, because the two are not the same act and
// must not share an allowance. The buyer's thirty an hour is sized for a person describing
// a broken order; an admin working the queue reaches that in two pages of triage, and the
// read then fails silently on every order page for the rest of the hour - the exact defect
// the queue exists to fix. Keyed the same way the other two are, per signed-in account, so
// one admin's traffic cannot starve another's, and sized so a full triage session never
// reaches it: twenty rows a page, and this is an order of magnitude above a long session.
export const CASE_ADMIN_READ_LIMIT = {
  prefix: 'order-case-admin-read',
  windowMs: 60 * 60 * 1000,
  max: 600,
  message: 'Too many case reads. Please wait an hour before trying again.',
  key: (req: any) =>
    `user-${(req as any).user?.id ?? ipKeyGenerator(String((req as any).ip ?? ''), 56)}`,
};

// The admin's refund queue, as a direct express-rate-limit instance.
//
// The admin refund queue's limiter lives in routes/order.routes.ts, beside the
// routes that use it: static analysis only recognises a limiter constructed in
// the file that registers the route, so importing it from here read as no
// limiter at all.

// The admin's case routes' limiter lives in routes/order.routes.ts, beside the
// seven routes that use it, for the same reason the refund queue's does: static
// analysis only recognises a limiter constructed in the file that registers the
// route. It reads its window, limit, prefix, key and message from ADMIN_CASE_LIMIT
// above, so the two still spend one allowance and answer in their own words.

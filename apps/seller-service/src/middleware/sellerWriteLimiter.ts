import { ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import { createLogger } from "@packages/libs/logs/structured-logger";

const logger = createLogger("seller-writes");

/**
 * The per-account write limiters for this mount: one bucket for the account the
 * write belongs to, and a second for the shop on the writes a buyer issues.
 *
 * Why these exist. Every state-changing route on this router carries a scoped
 * CSRF token and a role guard, and until now the only ceiling on any of them was
 * the gateway's 200 a minute per client address (apps/api-gateway/src/
 * rate-limiters.ts:76, RATE_LIMIT_API_MAX). An address-keyed ceiling is not an
 * account-keyed one: a caller with more than one address can spend it repeatedly
 * against a single seller, and every seller behind one office or carrier NAT
 * shares the address's budget with everyone else in it. Twenty-two writes with no
 * per-account bound is the shape that matters the day the marketplace is public
 * rather than the day it is fixed.
 *
 * Why 200. There is no measured per-seller write rate for these routes - the
 * service keeps no request histogram and this change does not invent one. So the
 * ceiling is the group backstop's own number, applied per account instead of per
 * address: 200 a minute is what a caller may already spend through the gateway
 * today, and moving the key from the address to the account is the change. A
 * number nobody can derive is a guess with a comment, so this one is derived from
 * the ceiling that already exists, and both are deploy knobs
 * (RATE_LIMIT_SELLER_WRITE_MAX, RATE_LIMIT_SELLER_SHOP_WRITE_MAX) for the
 * deployment that turns out to need a different one.
 *
 * What a seller who trips it reads. The route's own sentence, not a line about
 * the platform, with `code: "rate_limited"` so a client can tell a refusal from
 * breakage, a Retry-After of one window, and the three X-RateLimit headers beside
 * the standard ones. #1402 is the same rule for the admin surface.
 *
 * Two buckets, and only where they are two keys. On a seller's own write the
 * account and the caller are the same id, so a second bucket keyed on it would
 * count the same request twice and buy nothing; those routes carry one bucket. On
 * the writes a buyer issues - follow, unfollow, review, visit - the account the
 * write lands on is the shop and the caller is the buyer, so both are mounted, and
 * the shop's ceiling is five times the account's. That multiple is the whole
 * guarantee: every request spends one from the buyer's bucket and one from the
 * shop's, so the most a single buyer can contribute to a shop in one window is the
 * account ceiling, and a shop ceiling equal to it would let one buyer fill it and
 * refuse every other buyer of that shop for the rest of the window. Five is the
 * derivation - shop budget = account ceiling times the number of buyers one shop
 * should absorb in a window. It bounds one account to a fifth of the window and
 * raises a botnet's requirement to five accounts; it does not bound the botnet.
 *
 * delete-review and report-review carry only a review id, so the shop is not known
 * to the middleware without a read this layer does not do; they get the caller's
 * bucket and the address backstop. That gap costs budget precision rather than
 * permission, because both controllers enforce the ownership themselves: delete
 * scopes its row to the caller's own user id, and report requires the review to be
 * on the seller's own shop and answers an already-open report instead of creating a
 * second one. A shop bucket there would make the budget sharper; it is not what
 * stops one account acting on another's review.
 *
 * The budget is per mount, not per route. All twenty-two build their store on the
 * one SELLER_WRITE_STORE constant and the store keys as
 * `ratelimit:<prefix>:<key>` with no route component, so they all increment
 * `ratelimit:seller-writes:acct:<id>`: a seller has two hundred writes a minute
 * across this whole mount, not two hundred on each of twenty-two routes. That is
 * the intended shape and it is the tighter one - one account budget is a bound,
 * twenty-two would be a bound times the route count - and its cost is stated: a
 * client that loops on one write can refuse that account's other writes for the
 * rest of the window, which is what an account budget is for.
 *
 * The store fails open (packages/libs/redis/rate-limit-store.ts), so a limiter is
 * never the only guard on a write: the role guard, the CSRF token and the
 * gateway's address bucket are all still in the chain.
 */
export const SELLER_WRITE_STORE = "seller-writes";
export const SELLER_SHOP_WRITE_STORE = "seller-shop-writes";

/** A ceiling readable from the deploy environment, with a default. A value that is
 *  not a positive integer falls back rather than turning the ceiling into NaN,
 *  which express-rate-limit would read as no limit at all. */
export const writeCeiling = (raw: string | undefined, fallback: number): number => {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

/** The group backstop's number, per account. */
export const SELLER_WRITE_MAX = writeCeiling(process.env.RATE_LIMIT_SELLER_WRITE_MAX, 200);

/**
 * How many buyers' worth of budget one shop absorbs in a window.
 *
 * The account ceiling is the most a single buyer can contribute to a shop's
 * bucket, so the shop's ceiling has to be a multiple of it: equal ceilings would
 * let one buyer fill the shop's bucket and refuse every other buyer of that shop.
 * Five is a default a deployment can move; the number that matters is that it is
 * a multiple, which the spec asserts.
 */
export const SELLER_SHOP_WRITE_BUYERS = 5;

/** The floor a configured shop ceiling is raised to: two accounts' worth. */
export const SELLER_SHOP_WRITE_FLOOR_BUYERS = 2;

/**
 * The shop ceiling, with the knob held above the floor that keeps the guarantee.
 *
 * A deployment that sets RATE_LIMIT_SELLER_SHOP_WRITE_MAX at or below the account
 * ceiling restores the defect exactly - one buyer fills the shop's bucket again - and
 * a comment saying so is not a guard: the spec that pins the relationship runs where
 * CI leaves the variable unset. So the value is clamped, and the clamp says it fired,
 * because a deployment that set the knob wanted something and has to be told it did
 * not get it. The floor is two accounts' worth rather than five, and it is not the
 * literal minimum: the smallest value one buyer cannot fill is the account ceiling
 * plus one, which would leave a single request for every other buyer of that shop.
 * Two accounts' worth leaves one whole buyer's budget behind the first, which is
 * what makes the guarantee worth having, and a deployment that asked for 2 asked for
 * something the guarantee allows.
 */
export const clampedShopCeiling = (requested: number, accountMax: number = SELLER_WRITE_MAX): number => {
  const floor = accountMax * SELLER_SHOP_WRITE_FLOOR_BUYERS;
  if (requested >= floor) return requested;
  logger.warning(
    `[seller-writes] RATE_LIMIT_SELLER_SHOP_WRITE_MAX=${requested} is below twice the account ceiling (${accountMax}); raised to ${floor} so one buyer cannot fill a shop's bucket`,
  );
  return floor;
};

export const SELLER_SHOP_WRITE_MAX = clampedShopCeiling(
  writeCeiling(process.env.RATE_LIMIT_SELLER_SHOP_WRITE_MAX, SELLER_WRITE_MAX * SELLER_SHOP_WRITE_BUYERS),
);

/**
 * The account key: the authenticated actor's id.
 *
 * These limiters are mounted after the session and role guards, so `req.user` is
 * the account the request is being made as. The address is only the fallback for
 * a request that somehow reached the limiter without one - it keeps the bucket
 * bounded rather than letting every such request share a single `acct:undefined`
 * key.
 */
export const accountBucketKey = (req: any): string => {
  const id = req?.user?.id;
  if (typeof id === "string" && id.length > 0) return `acct:${id.toLowerCase()}`;
  return `addr:${ipKeyGenerator(String(req?.ip ?? ""), 56)}`;
};

/**
 * The shop key for the writes a buyer issues: the shop named in the body.
 *
 * The controllers read the same field (controllers/seller/follows.ts:13,
 * controllers/seller/reviews.ts:19, controllers/seller/analytics.ts:195), so a
 * request whose body names a shop is counted against that shop. One whose body
 * names none falls back to the caller's own bucket, which keeps the bucket
 * bounded instead of pooling every malformed request on one key.
 */
export const shopBucketKey = (req: any): string => {
  const shopId = req?.body?.shopId;
  // The shape the controllers require before they read the row (follows.ts:13,
  // reviews.ts:19, analytics.ts:195 all refuse a body that fails this). Applying it
  // here means a buyer cannot mint a Redis key per junk string for requests the
  // controllers reject anyway; a body that names no usable shop falls back to the
  // caller's own bucket, which keeps the bucket bounded.
  if (typeof shopId === "string" && /^[0-9a-fA-F]{24}$/.test(shopId)) return `shop:${shopId.toLowerCase()}`;
  return accountBucketKey(req);
};

const refused = (message: string) => (_req: any, res: any) => {
  res.set("Retry-After", "60");
  res.status(429).json({
    success: false,
    message,
    code: "rate_limited",
    retryAfter: 60,
  });
};

/** The account's own budget. Every write on this mount carries one. */
export const sellerWriteOptions = (message: string, max: number = SELLER_WRITE_MAX) => ({
  windowMs: 60 * 1000,
  max,
  store: new RedisRateLimitStore(SELLER_WRITE_STORE),
  standardHeaders: true,
  // The three X-RateLimit headers as well as the standard ones, because the
  // client that reads them here is a seller's dashboard, not a browser: it is
  // told how much of the budget is left before it has to guess.
  legacyHeaders: true,
  keyGenerator: accountBucketKey,
  handler: refused(message),
});

/** The shop's budget, on the writes a buyer issues against a shop. */
export const sellerShopWriteOptions = (message: string, max: number = SELLER_SHOP_WRITE_MAX) => ({
  windowMs: 60 * 1000,
  max,
  store: new RedisRateLimitStore(SELLER_SHOP_WRITE_STORE),
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: shopBucketKey,
  handler: refused(message),
});

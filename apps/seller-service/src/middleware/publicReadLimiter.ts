import { ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";

/**
 * The four public shop reads, counted in one bucket.
 *
 * CodeQL flags GET /get-seller/:id and GET /get-reviews/:id as authorization
 * handlers with no rate limit in their own chain (js/missing-rate-limiting). Both
 * are unauthenticated - a shopper's browser reads a shop's profile, its products,
 * its events and its reviews with no session - so the only identity a caller
 * cannot choose is the client address.
 *
 * One bucket for all four rather than four buckets: a single shop page view issues
 * three of these reads, so four separate buckets would hand one page view three
 * allowances and let a crawler walk the catalogue at four times the rate any one
 * bucket allows.
 *
 * 120 a minute is about 40 shop page views for one address, or 30 when the reviews
 * tab loads too. That is above blog-service's 60 for its public reads because a
 * shop page costs three reads where a blog page costs one, so 120 here is the same
 * page-view allowance 60 buys there. It is deliberately below the gateway's 200 on
 * /seller, so for one address this counter refuses first - at a rate a shopper can
 * read, where the mount counts raw requests.
 *
 * The options are a factory called inline in each route chain, not a named limiter
 * instance. admin-service records why at
 * apps/admin-service/src/routes/admin.routes.ts:210-216: the scan does not credit a
 * limiter passed as a named reference, even in the same chain, and a route carrying
 * one stays flagged. The number, the store prefix and the key live here so the four
 * chains cannot drift apart; only the `rateLimit(...)` call is repeated.
 */
export const SELLER_PUBLIC_READ_STORE = "seller-public-reads";

/**
 * The ceiling, readable from the deploy environment with 120 as the default.
 *
 * One bucket covers all four routes and a shop page view costs three reads, four
 * when the reviews tab loads, so 120 a minute is about forty page views a minute
 * for one address. That is the right default for one shopper and the wrong number
 * for a shared address: an office, a campus or a carrier NAT puts everyone behind
 * one address into this one bucket, and forty pages a minute between them is a
 * refusal that reads as "you are too fast" to somebody who is not. The number is a
 * deploy knob for that reason - an operator meeting that complaint raises it here
 * without another PR - and it stays a shared bucket, because a per-shop key would
 * hand a crawler rotating shop ids a fresh allowance per shop.
 *
 * A value that is not a positive integer falls back to the default rather than
 * turning the ceiling into NaN, which express-rate-limit would read as no limit.
 */
const readCeiling = (raw: string | undefined): number => {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 120;
};

export const SELLER_PUBLIC_READ_MAX = readCeiling(process.env.RATE_LIMIT_SELLER_PUBLIC_READS_MAX);

export const sellerPublicReadOptions = (max: number = SELLER_PUBLIC_READ_MAX) => ({
  windowMs: 60 * 1000,
  max,
  // Its own prefix: a shared one would let a crawler on another surface refuse a
  // shopper here, and these four are the only public routes the service has.
  store: new RedisRateLimitStore(SELLER_PUBLIC_READ_STORE),
  standardHeaders: true,
  legacyHeaders: false,
  // No account to key on - the routes are unauthenticated. ipKeyGenerator folds an
  // IPv6 address to its /56, so rotating addresses inside one block does not buy a
  // fresh bucket.
  keyGenerator: (req: any) => ipKeyGenerator(String(req.ip ?? ""), 56),
  message: {
    success: false,
    message: "Too many shop page requests. Please wait a minute and try again.",
    retryAfter: 60,
  },
});

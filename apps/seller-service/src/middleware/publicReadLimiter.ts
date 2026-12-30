import { ipKeyGenerator } from "express-rate-limit";
import { accountRateLimitKey } from "@packages/middleware/accountRateLimitKey";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import { isValidSlug } from "@packages/utils/slug";

/**
 * The four public shop reads, in three buckets, because they have two callers and
 * one of them reads one shop at a time.
 *
 * CodeQL flags GET /get-seller/:id and GET /get-reviews/:id as authorization
 * handlers with no rate limit in their own chain (js/missing-rate-limiting). All
 * four are unauthenticated - a shop's profile, its products, its events and its
 * reviews are read with no session - and they are not read by the same client:
 *
 *   - GET /get-seller/:id is read by the storefront's own server. The shop page is
 *     a server component, so apps/user-ui/src/app/(routes)/shop/[id]/page.tsx:17
 *     issues this read from the Next server for generateMetadata and for the page
 *     body, and that one process serves every shopper. Its address is the
 *     storefront's, not the shopper's, and it sends no x-forwarded-for of its own.
 *   - the other three are read by the shopper's browser (seller-profile.tsx), so
 *     their address is the shopper's.
 *
 * The address key therefore means two different things on this mount, and a single
 * bucket keyed on it is a whole-site ceiling for the profile read: every shop page
 * view in the site is one request from one address, and the 121st page view in a
 * minute is refused however many different shoppers made them. That is the failure
 * DEPLOY.md warns about for every address-keyed limiter. So the profile read is
 * counted twice, which is the shape a per-path key needs to be safe at all:
 *
 *   - a fine bucket keyed on the shop segment AND the caller's address, at 600 a
 *     minute: ten page views a second for one shop, which is five times the 120 this
 *     read had before it was keyed per shop, so a shop whose traffic matters is not
 *     lowered by the change. The shop segment is the id or slug the route accepts
 *     (controllers/seller/shop.ts:257-262); the address is there because a key on the
 *     shop alone is a victim key - a stranger could spend a shop's whole allowance and
 *     deny its page, which is measured in
 *     tests/unit/seller-public-read-limiter.spec.ts and was the reason for the change.
 *     Adding the address costs legitimate traffic nothing, because the storefront's
 *     server is one address for the whole site and keeps one bucket per shop.
 *   - a coarse bucket keyed on the address, at ten times the fine ceiling, as the
 *     backstop. A fine bucket on its own bounds nobody: the segment is
 *     caller-supplied, so a caller that invents one per request gets a fresh bucket
 *     per request, and the keys pile up in Redis as well. That is the same argument
 *     the gateway makes for never keying its own limiters on the path
 *     (apps/api-gateway/src/rate-limiters.ts:61-70), and it applies here: the fine
 *     bucket spreads a shop's own traffic, the coarse one bounds a caller. Its
 *     ceiling is set to fire on abuse and not on a busy storefront: 6000 a minute is
 *     a hundred page views a second for the whole site when the storefront's own
 *     address is the caller, and a ceiling that every shop reaches at once would fail
 *     the site the way the gateway's 200 does.
 *
 * The three browser reads keep one address bucket, where the address is the caller
 * and a shop page view costs three of them.
 *
 * What none of this bounds is the edge, and the storefront's read still crosses it
 * unless the deployment gives it somewhere else to go: the page resolves its base
 * from SELLER_SERVICE_INTERNAL_URL when that and the internal token are both set
 * (apps/user-ui/src/utils/seller-read-endpoint.ts), and goes out through the gateway
 * otherwise, where /seller is counted at 200 a minute per client address - and the
 * client there is the storefront server, one address for the whole site. Unset, the
 * gateway's 200 is the binding ceiling on shop page views and these buckets only
 * decide who is refused first once traffic gets past it. Set, this read never
 * reaches the edge and these buckets are its only ceiling - and the coarse one is
 * then keyed on the storefront's own address, so it is a site-wide 6000 a minute,
 * which is why it is a deploy knob and not a constant.
 *
 * The options are factories called inline in each route chain, not named limiter
 * instances. admin-service records why at
 * apps/admin-service/src/routes/admin.routes.ts:210-216: the scan does not credit a
 * limiter passed as a named reference, even in the same chain, and a route carrying
 * one stays flagged. The numbers, the store prefixes and the keys live here so the
 * chains cannot drift apart; only the `rateLimit(...)` calls are repeated.
 */
export const SELLER_PUBLIC_READ_STORE = "seller-public-reads";
export const SELLER_SHOP_READ_STORE = "seller-shop-reads";
export const SELLER_SHOP_BACKSTOP_STORE = "seller-shop-read-backstop";

/**
 * A ceiling readable from the deploy environment, with a default.
 *
 * All three are deploy knobs because all three can be wrong for a deployment: the
 * address bucket for a shared address (an office, a campus, a carrier NAT puts
 * everyone behind one address into it), the shop bucket for a shop whose own
 * traffic is a crawler or a launch, the backstop for a deployment that reaches this
 * service around the gateway. A value that is not a positive integer falls back to
 * the default rather than turning the ceiling into NaN, which express-rate-limit
 * would read as no limit at all.
 */
const readCeiling = (raw: string | undefined, fallback: number): number => {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export const SELLER_PUBLIC_READ_MAX = readCeiling(process.env.RATE_LIMIT_SELLER_PUBLIC_READS_MAX, 120);
export const SELLER_SHOP_READ_MAX = readCeiling(process.env.RATE_LIMIT_SELLER_SHOP_READS_MAX, 600);
export const SELLER_SHOP_BACKSTOP_MAX = readCeiling(process.env.RATE_LIMIT_SELLER_SHOP_BACKSTOP_MAX, 6000);
// A write ceiling, not a read one: sixty a minute is what the other write buckets in this
// repo already carry (admin writes 60, the auth account writes 60), and a seller reports a
// review a handful of times a week, so this bounds a loop and never a person.
export const SELLER_REPORT_REVIEW_MAX = readCeiling(process.env.RATE_LIMIT_SELLER_REPORT_REVIEW_MAX, 60);

/** The two shapes the route accepts as a shop segment: a Mongo id, or a slug. */
const OBJECT_ID = /^[0-9a-f]{24}$/i;

/**
 * The fine bucket key: the shop the path names AND the caller's address, or the
 * caller's address alone when the segment is neither an id nor a slug.
 *
 * The shop alone is a victim key. With the key `shop:X`, a stranger's requests spend
 * shop X's allowance, and at 600 a minute a stranger can deny one shop's page for the
 * rest of the minute for 600 requests - while the address backstop is set for a busy
 * storefront and never notices. Keying on the shop and the caller fixes that and costs
 * legitimate traffic nothing: the storefront's Next server is one address for the whole
 * site, so it keeps exactly one bucket per shop at 600, and a stranger's requests land
 * in buckets of their own.
 *
 * What this gives up, stated where the ceiling is defined rather than left to be
 * discovered: per-shop total work is no longer bounded at 600 a minute when several
 * addresses read one shop. Each caller is bounded by the coarse bucket (6000) and, at
 * the edge, by the gateway's 200 a minute per address; the shop's own page stays up
 * for real buyers while a stranger is refused. That is the right way round - a victim
 * key is a worse failure than a ceiling that several callers can each spend.
 *
 * The predicate is the route's own: getSellerInfo refuses a segment that is neither
 * an id nor a slug (controllers/seller/shop.ts:259-262), so a segment that fails here
 * cannot reach a shop and has no shop to be counted against. Folding the id to lower
 * case keeps one shop on one key however the id is typed.
 */
export const shopBucketKey = (segment: unknown, address: string): string => {
  const raw = typeof segment === "string" ? segment : "";
  const shop = OBJECT_ID.test(raw)
    ? `shop:${raw.toLowerCase()}`
    : isValidSlug(raw)
      ? `shop:${raw}`
      : null;
  // Both halves always: a key that drops the address for a valid segment is the victim
  // key this function exists to not be.
  return shop ? `${shop}:addr:${address}` : `addr:${address}`;
};

const tooMany = (message: string) => ({
  success: false,
  message,
  retryAfter: 60,
});

/**
 * The bucket for the authorized seller writes: every POST/PUT/PATCH/DELETE on this router
 * behind a role check. CodeQL reports each of them in turn as an authorization handler with
 * no rate limit in its own chain, and it moves to the next one as soon as the file changes,
 * so they are limited together rather than one per cut.
 *
 * The key is the account isAuthenticated loaded, not the address: every seller sits behind
 * the same proxy, and an address bucket would refuse one seller for a neighbour's traffic.
 * The address is only the fallback for a request that arrives with no account, which the
 * role guards refuse before this runs.
 *
 * Sixty a minute is the repo's write ceiling - admin writes and the auth account buckets
 * carry the same number - and it is far past a person: a seller edits a shop, an event or a
 * profile a handful of times a session.
 */
export const SELLER_WRITE_STORE = "seller-writes";
export const SELLER_WRITE_MAX = readCeiling(process.env.RATE_LIMIT_SELLER_WRITES_MAX, 60);
export const sellerWriteOptions = (max: number = SELLER_WRITE_MAX) => ({
  windowMs: 60 * 1000,
  max,
  store: new RedisRateLimitStore(SELLER_WRITE_STORE),
  standardHeaders: true,
  legacyHeaders: false,
  // The account whichever of `req.user` / `req.seller` the guard populated, with the role in the
  // key. See `accountRateLimitKey`: reading `req.user` alone keys every seller on their address.
  keyGenerator: (req: any) => accountRateLimitKey(req),
  message: tooMany("Too many changes. Please wait a minute and try again."),
});

/**
 * The bucket for the authorized reads: the seller dashboard figures, a seller's own review
 * of one order, and the two buyer reads that live on this router. Same reasoning as the
 * writes for the key, and the reads' ceiling rather than the writes' because these are the
 * calls a dashboard makes several of on one screen.
 */
export const SELLER_ACCOUNT_READ_STORE = "seller-account-reads";
export const SELLER_ACCOUNT_READ_MAX = readCeiling(process.env.RATE_LIMIT_SELLER_ACCOUNT_READS_MAX, 120);
export const sellerAccountReadOptions = (max: number = SELLER_ACCOUNT_READ_MAX) => ({
  windowMs: 60 * 1000,
  max,
  store: new RedisRateLimitStore(SELLER_ACCOUNT_READ_STORE),
  standardHeaders: true,
  legacyHeaders: false,
  // The account whichever of `req.user` / `req.seller` the guard populated, with the role in the
  // key. See `accountRateLimitKey`: reading `req.user` alone keys every seller on their address.
  keyGenerator: (req: any) => accountRateLimitKey(req),
  message: tooMany("Too many requests. Please wait a minute and try again."),
});

/** The bucket for the one authenticated write CodeQL flagged: POST /report-review. */
export const SELLER_REPORT_REVIEW_STORE = "seller-report-review";

/**
 * POST /report-review is the only authenticated write in this service with no limit on
 * it, and CodeQL reports it as js/missing-rate-limiting against the route's own chain.
 *
 * Same window, store and response shape as the review reads beside it, so a seller sees one
 * kind of refusal on this router rather than two; the ceiling is the repo's write ceiling
 * (sixty a minute, as the admin and auth write buckets carry) rather than the reads' 120,
 * because this route writes a row and a report a minute is already far past a person. The
 * key is the seller,
 * not the address: the reads can key on the address because their caller is a browser,
 * but every seller here sits behind the same proxy, and an address-keyed bucket would
 * refuse one seller for a neighbour's traffic. The address is only the fallback for a
 * request that reached this far with no seller identity, which isAuthenticated refuses with
 * a 401 and isSeller with a 403 before this runs - so the fallback is unreachable today and
 * must stay that way: it exists so the limiter cannot throw, not so it can bucket an
 * anonymous caller.
 */
export const sellerReportReviewOptions = (max: number = SELLER_REPORT_REVIEW_MAX) => ({
  windowMs: 60 * 1000,
  max,
  store: new RedisRateLimitStore(SELLER_REPORT_REVIEW_STORE),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => accountRateLimitKey(req),
  message: tooMany("Too many review reports. Please wait a minute and try again."),
});

/** The bucket for the three reads the shopper's browser issues. */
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
  // fresh bucket. Here the address is the shopper's browser, which is what the key
  // is meant to be.
  keyGenerator: (req: any) => ipKeyGenerator(String(req.ip ?? ""), 56),
  message: tooMany("Too many shop page requests. Please wait a minute and try again."),
});

/**
 * The coarse bucket for GET /get-seller/:id, keyed on the caller's address.
 *
 * Mounted before the fine one, so a caller that has already spent its own budget
 * does not get to spend a shop's. Ten times the fine ceiling is a hundred shop page
 * views a second for one caller: high enough that a busy storefront never reaches it,
 * and still a bound on a caller inventing a segment per request.
 */
export const sellerShopBackstopOptions = (max: number = SELLER_SHOP_BACKSTOP_MAX) => ({
  windowMs: 60 * 1000,
  max,
  store: new RedisRateLimitStore(SELLER_SHOP_BACKSTOP_STORE),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => ipKeyGenerator(String(req.ip ?? ""), 56),
  message: tooMany("Too many shop page requests. Please wait a minute and try again."),
});

/**
 * The fine bucket for GET /get-seller/:id, keyed on the shop and the caller.
 *
 * `req.params.id` is populated before the chain runs: express matches the route and
 * fills the params for the layer before it calls the middleware in that layer's
 * stack, so the segment is available here.
 *
 * The address half is not decoration: without it this bucket is a key a stranger can
 * spend on a shop they do not own. See `shopBucketKey` for what that costs and what
 * this gives up in exchange.
 */
export const sellerShopReadOptions = (max: number = SELLER_SHOP_READ_MAX) => ({
  windowMs: 60 * 1000,
  max,
  store: new RedisRateLimitStore(SELLER_SHOP_READ_STORE),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    shopBucketKey(req.params?.id, ipKeyGenerator(String(req.ip ?? ""), 56)),
  message: tooMany("Too many views of this shop page. Please wait a minute and try again."),
});

import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

/**
 * Failed attempts allowed per IP, per route, per 15 minutes (auth-service direct
 * access). Default 10. CI raises it with LOGIN_RATE_LIMIT_MAX; production leaves
 * it unset.
 */
const loginMax = parseInt(process.env.LOGIN_RATE_LIMIT_MAX || "", 10);
const attemptsAllowed = Number.isFinite(loginMax) && loginMax > 0 ? loginMax : 10;

// One bucket per IP and route. A single bucket for every login route meant that
// users behind one NAT (campus, office, mobile carrier) shared 10 attempts, and
// then admins from that IP got 429 as well.
// The route is the matched pattern ("/login-user"), not the raw URL path: Express
// routes case-insensitively and ignores a trailing slash, so keying on req.path
// would give "/LOGIN-user" and "/login-user/" a fresh bucket each. The fallback
// (no matched route) is normalised the same way.
// Same address resolution the gateway uses. Express leaves req.ip undefined in
// some proxy setups and in test harnesses, and ipKeyGenerator(undefined) throws
// inside the limiter - which turns a login or change-password request into a
// 500 on exactly the routes that must never fail that way.
const clientAddress = (req: any): string =>
  ipKeyGenerator(req.ip || req.socket?.remoteAddress || "anonymous");

const perIpAndRoute = (req: any) => {
  const route =
    typeof req.route?.path === "string"
      ? req.route.path
      : String(req.path).toLowerCase().replace(/\/+$/, "");
  return `${clientAddress(req)}:${req.method}:${req.baseUrl}${route}`;
};

/**
 * /refresh-token. The gateway limits this path per address (refreshLimiter, 30 a
 * minute by default), and that was the only ceiling on it - the route is also
 * reachable directly, where nothing in this service counted it.
 *
 * At least as generous as the gateway's default on purpose. Refresh is an
 * ordinary client action - every 15 minutes per open tab - and a service bucket
 * that binds before the gateway's would answer 429 to a normal burst, which for
 * this route means a browser that cannot renew its session. Successful refreshes
 * count too: the ceiling is on the work, not on the failures.
 */
const refreshMaxFromEnv = parseInt(process.env.RATE_LIMIT_REFRESH_SERVICE_MAX || "", 10);
const refreshesAllowed = Number.isFinite(refreshMaxFromEnv) && refreshMaxFromEnv > 0
  ? refreshMaxFromEnv
  : 60;

// The store's prefix, named so a test can prove the bucket is its own: sharing a
// counter with the login limiter would let one spend the other's allowance.
export const REFRESH_LIMITER_STORE = "auth-refresh";

// Exported rather than inlined because two of these are decisions rather than
// numbers, and neither is observable through the middleware's behaviour in a
// test harness: a successful refresh must count (the login limiter skips
// successes, this one must not), and the ceiling must stay above the gateway's.
export const refreshLimiterOptions = {
  windowMs: 60 * 1000,
  max: refreshesAllowed,
  skipSuccessfulRequests: false,
};

export const refreshRateLimiter = rateLimit({
  ...refreshLimiterOptions,
  store: new RedisRateLimitStore(REFRESH_LIMITER_STORE),
  keyGenerator: perIpAndRoute,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many session refreshes. Please wait a moment before trying again.",
  },
});

/**
 * Login routes: only failed attempts count (a 4xx/5xx response), so successful
 * logins from a shared IP never use the allowance up.
 */
export const loginRateLimiter = rateLimit({
  store: new RedisRateLimitStore("auth-login"),
  windowMs: 15 * 60 * 1000,
  max: attemptsAllowed,
  skipSuccessfulRequests: true,
  keyGenerator: perIpAndRoute,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many login attempts. Please try again after 15 minutes.",
  },
});

/**
 * Logout carries no auth on purpose - it has to work from whatever cookies the
 * browser still has - so anyone can send it. A live session may end itself once;
 * this keeps one address from trying to end other people's in a loop. Keyed per
 * IP and route like its neighbours: one bucket for every logout route meant 20
 * logouts for a whole NAT address, and the first person to spend them locked out
 * everyone else behind it.
 */
export const logoutLimiter = rateLimit({
  store: new RedisRateLimitStore("auth-logout"),
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: perIpAndRoute,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests. Please try again later.",
  },
});

/**
 * Forgot-password and OTP routes: every request counts, because a "successful"
 * forgot-password sends an email and must stay limited. Per IP and route.
 */
export const otpRateLimiter = rateLimit({
  store: new RedisRateLimitStore("auth-otp"),
  windowMs: 15 * 60 * 1000,
  max: attemptsAllowed,
  keyGenerator: perIpAndRoute,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many attempts. Please try again after 15 minutes.",
  },
});

/**
 * Looser limit for registration, OTP check and password reset routes when auth-service
 * is reached directly (the gateway already limits these to 5 per minute).
 *
 * One shared budget per address, deliberately not per route. Six routes mount
 * this limiter (user-registration, verify-user, reset-password-user,
 * seller-registration, verify-seller, reset-password-seller), and 60 per 15
 * minutes is the ceiling for that address across all of them - the same window
 * an attacker gets for guessing OTPs and resetting passwords. Keying it per
 * route, the way the neighbours above are keyed, would have multiplied that
 * ceiling by six the moment this limiter gained a keyGenerator: an edit that
 * looked like consistency and was a sixfold loosening. The fixed name in the
 * key is what says so out loud; the address alone is the identity.
 *
 * The gateway keys the opposite way on purpose and neither layer should be
 * "corrected" to match the other without deciding which problem is being
 * solved: the gateway's authLimiter is address+path at 5/min because one shared
 * bucket there locked busy addresses out of everything, so it shapes normal
 * traffic per route, while this one defends direct access to the service port.
 * Production-visible ceiling is this one: 60 sensitive auth actions per address
 * per 15 minutes across all six routes, tighter than the gateway's 75 per route.
 * A campus or carrier NAT therefore gets 60 in total per quarter hour, which is
 * the cost of aggregating and is the tighter reading of the two.
 */
export const sensitiveRouteLimiter = rateLimit({
  keyGenerator: (req: any) => `sensitive-route:${clientAddress(req)}`,
  store: new RedisRateLimitStore("auth-sensitive"),
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests. Please try again later.",
  },
});

/**
 * Changing a password takes the current one, so the route is a place to guess
 * an account's password with a stolen 15-minute access token. Five tries per
 * account (falling back to the IP when there is no account yet) per 15 minutes.
 */
export const changePasswordLimiter = rateLimit({
  store: new RedisRateLimitStore("auth-change-password"),
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  // Keyed on the account, whichever kind it is: a seller token has no req.user,
  // so without req.seller the seller route would fall back to the address and
  // five tries per seller would become five per network.
  keyGenerator: (req: any) =>
    `change-password:${req.user?.id ?? req.seller?.id ?? clientAddress(req)}`,
  message: {
    success: false,
    message: "Too many attempts. Please try again after 15 minutes.",
  },
});

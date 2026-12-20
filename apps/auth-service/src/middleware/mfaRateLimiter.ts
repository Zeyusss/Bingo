import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";

/**
 * The admin second-factor routes: twelve failures per address per route per fifteen
 * minutes.
 *
 * Only failures count, so an operator signing in, stepping up and replacing a phone in one
 * afternoon never spends the allowance - the ceiling is on guessing, not on working. The
 * per-challenge limit (five wrong codes) is the first wall; this is the one that survives
 * a caller who throws away the challenge and starts again, which costs a password entry
 * each time and therefore also the login limiter's delay.
 *
 * The route is part of the key for the reason the login limiter records: one bucket across
 * the nine routes would let a step-up spend the sign-in allowance.
 */
const maxFromEnv = parseInt(process.env.ADMIN_MFA_RATE_LIMIT_MAX || "", 10);
const attemptsAllowed = Number.isFinite(maxFromEnv) && maxFromEnv > 0 ? maxFromEnv : 12;

export const ADMIN_MFA_LIMITER_STORE = "auth-admin-mfa";

const clientAddress = (req: any): string =>
  ipKeyGenerator(req.ip || req.socket?.remoteAddress || "anonymous");

const perAddressAndRoute = (req: any) => {
  const route =
    typeof req.route?.path === "string"
      ? req.route.path
      : String(req.path).toLowerCase().replace(/\/+$/, "");
  return `${clientAddress(req)}:${req.method}:${req.baseUrl}${route}`;
};

export const adminMfaRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: attemptsAllowed,
  skipSuccessfulRequests: true,
  store: new RedisRateLimitStore(ADMIN_MFA_LIMITER_STORE),
  keyGenerator: perAddressAndRoute,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many attempts. Please wait a few minutes before trying again.",
  },
});

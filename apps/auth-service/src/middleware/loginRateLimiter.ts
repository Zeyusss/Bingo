import rateLimit from "express-rate-limit";

/**
 * 10 login attempts per IP per 15 minutes (auth-service direct access).
 * The counter is shared by every login route, so a test run that logs in as a
 * user, a seller and an admin from one IP uses it up; CI raises it with
 * LOGIN_RATE_LIMIT_MAX. Production leaves it unset.
 */
const loginMax = parseInt(process.env.LOGIN_RATE_LIMIT_MAX || "", 10);
export const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number.isFinite(loginMax) && loginMax > 0 ? loginMax : 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many login attempts. Please try again after 15 minutes.",
  },
});

/**
 * Looser limit for registration, OTP check and password reset routes when auth-service
 * is reached directly (the gateway already limits these to 5 per minute).
 */
export const sensitiveRouteLimiter = rateLimit({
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
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => `change-password:${req.user?.id ?? req.ip}`,
  message: {
    success: false,
    message: "Too many attempts. Please try again after 15 minutes.",
  },
});

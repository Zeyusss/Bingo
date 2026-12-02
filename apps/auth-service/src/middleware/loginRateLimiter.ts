import rateLimit from "express-rate-limit";

/** 10 login attempts per IP per 15 minutes (auth-service direct access). */
export const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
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

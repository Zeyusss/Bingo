import { Request, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";

// The gateway's limiter factory, in its own module so a test can build a limiter
// and drive it without booting the gateway.
export const createRateLimiter = (
  name: string,
  windowMs: number,
  max: number,
  message: string,
  // Paths this limiter does not count. Passed in rather than matched globally:
  // under `app.use("/mount", limiter, ...)` Express strips the mount, so a
  // global compare sees "/" for the mounted route and "/health" for
  // "/mount/health" - which would exempt a real path into the proxy.
  skipPaths: string[] = [],
) => {
  return rateLimit({
    windowMs,
    max,
    // One counter for all replicas; the default in-memory store would give
    // every replica its own full limit.
    store: new RedisRateLimitStore(name),
    message: {
      error: message,
      retryAfter: Math.ceil(windowMs / 1000),
      type: "rate_limit_exceeded",
    },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) => {
      // ipKeyGenerator folds an IPv6 address to its /56 so a client cannot
      // dodge the limit by rotating addresses inside its own block
      return ipKeyGenerator(req.ip || req.socket.remoteAddress || "anonymous");
    },
    handler: (req: Request, res: Response) => {
      const retryAfter = Math.ceil(windowMs / 1000);
      res.set({
        "Retry-After": retryAfter.toString(),
        "X-RateLimit-Limit": max.toString(),
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": new Date(Date.now() + windowMs).toISOString(),
      });
      res.status(429).json({
        status: "error",
        message: message,
        code: "rate_limited",
      });
    },
    skip: (req: Request) => skipPaths.includes(req.path),
  });
};

// Defaults are the production limits; environments (CI, staging) override
// them with RATE_LIMIT_*_MAX instead of the code masking their 429s.
export const limitFromEnv = (name: string, dflt: number) => {
  const v = parseInt(process.env[name] || "", 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
};

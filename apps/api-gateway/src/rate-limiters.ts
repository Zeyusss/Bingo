import { Request, Response } from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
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

// The api group used to be one limiter instance mounted over seven services, so
// a caller had one budget for all of them: spend it on /product and /order,
// /chatting and the rest refuse the same address, and what the user sees is the
// site stopping rather than one page being rate-limited.
//
// Each mount gets its own bucket now, and the key is the mount - the route
// class - never the path. A per-path key mints a bucket per id
// (/order/api/order/<id>), which is no limit at all once the caller can invent
// keys, plus unbounded keys in redis. The auth limiter's
// `${ip}:${normalizeRoutePath(req.path)}` is right for login/verify/reset, a
// fixed handful of paths, and wrong here for that reason.
export const createApiRouteLimiter = (route: string, skipPaths: string[] = []) =>
  createRateLimiter(
    `api-${route}`,
    60 * 1000,
    limitFromEnv("RATE_LIMIT_API_MAX", 200),
    "API rate limit exceeded. Please reduce request frequency.",
    skipPaths,
  );

// Per-mount buckets on their own would lift one address's ceiling from 200 a
// minute to 1,400 across the seven mounts, so a looser per-address backstop
// stays on the whole group. 600 is three times today's total and still lets two
// mounts sit at their own 200, which is what keeps one busy mount from starving
// a quiet one; the alternative that holds the total at 200 gives every mount 28
// a minute, under what a single page view of that service costs.
export const createApiBackstopLimiter = (skipPaths: string[] = []) =>
  createRateLimiter(
    "api",
    60 * 1000,
    limitFromEnv("RATE_LIMIT_API_GLOBAL_MAX", 600),
    "Too many requests. Please wait a moment before trying again.",
    skipPaths,
  );

// The admin dashboard's three mounts shared one bucket too: the revenue panel,
// the dashboard root (which also carries device-usage and world-activity) and
// /order/api/get-recent-orders all counted into one 500-a-minute counter per
// address. A page load asks three of them, and a panel stuck refetching spends
// the whole budget on its own: the recent-orders table and the rest of the
// dashboard then refuse the same address, which is the failure the api group had.
//
// Same shape as the api group: one bucket per mount, keyed on the mount, plus a
// per-address backstop over the group. The backstop is deliberately below the sum
// of the mounts - 1,000 against three at 500 - so it can actually refuse. A
// backstop set at the total would never fire, and a guard no request can reach is
// one nobody can prove.
export const createDashboardRouteLimiter = (route: string, skipPaths: string[] = []) =>
  createRateLimiter(
    `dashboard-${route}`,
    60 * 1000,
    limitFromEnv("RATE_LIMIT_DASHBOARD_MAX", 500),
    "Dashboard rate limit exceeded. Reducing polling frequency temporarily.",
    skipPaths,
  );

export const createDashboardBackstopLimiter = (skipPaths: string[] = []) =>
  createRateLimiter(
    "dashboard",
    60 * 1000,
    limitFromEnv("RATE_LIMIT_DASHBOARD_GLOBAL_MAX", 1000),
    "Dashboard rate limit exceeded. Reducing polling frequency temporarily.",
    skipPaths,
  );

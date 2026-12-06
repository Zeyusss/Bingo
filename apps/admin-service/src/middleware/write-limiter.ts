import type { Request, Response } from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";

// One write allowance per client address, shared across replicas and routes.
// Installed after identity/role checks, so rejected callers cannot consume the
// budget before authorization. Reads are deliberately unchanged.
export const createAdminWriteLimiter = (max = 60) => rateLimit({
  windowMs: 60_000,
  max,
  store: new RedisRateLimitStore("admin-writes"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => ipKeyGenerator(req.ip || req.socket.remoteAddress || "anonymous"),
  handler: (_req: Request, res: Response) => {
    res.set("Retry-After", "60");
    res.status(429).json({ status: "error", message: "Too many changes. Please try again in a minute.", code: "rate_limited" });
  },
});
export const adminWriteLimiter = createAdminWriteLimiter();

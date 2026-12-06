import express, {Router} from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { hasUserAccount } from "@packages/middleware/authorizeRoles";
import { requireBrowserOrigin } from "@packages/middleware/require-browser-origin";
import { getRecommendedProducts } from "../controllers/recommendation";

const router: Router = express.Router();

// A read that writes: the handler rewrites the caller's cached picks
// (prisma.userAnalytics.update) on every request, so it carries its own origin
// check - the backstop passes GET by design. See packages/middleware/require-browser-origin.ts.
// Sixty a minute per account. The handler scores the catalogue and rewrites the
// caller's cached picks, so an authenticated loop here is a full table read and a
// write each time; a person loading the home page a few times is nowhere near it.
// Keyed on the account after the guards, so a shared carrier address is not one
// bucket and a signed-in account cannot get a fresh one by changing network.
// Written inline at the registration: static analysis only counts a limiter it can
// see built where the route is registered.
router.get(
  "/get-recommendation-products",
  isAuthenticated,
  hasUserAccount,
  requireBrowserOrigin,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("recommendation-read"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many recommendation requests. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getRecommendedProducts
);

export default router;
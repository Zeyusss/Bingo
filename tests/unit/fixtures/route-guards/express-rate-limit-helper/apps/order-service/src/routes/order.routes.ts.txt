// A limiter written as the package's named export. The checker classifies
// middleware by name to tell a guard from a helper, and this is the name that
// slipped through: a capital R with no "er" after "Limit" matched neither
// `rateLimit` nor `RateLimiter`, so the route was reported as carrying
// something the checker could not classify and failed closed. Row 334.
import express from "express";
const router = express.Router();
router.get(
  "/get-user-orders",
  isAuthenticated,
  hasUserAccount,
  expressRateLimit({ windowMs: 60 * 1000, max: 60 }),
  getUserOrders
);
export default router;

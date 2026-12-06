// The negative control for row 334. `ExpressRateLimitBypass` is not a limiter: it
// carries "RateLimit" with a capital R and no "er", which is exactly the shape a
// `[Rr]ateLimit` alternative would have accepted as a helper. The name list is
// exact names, so the checker must still refuse this tree.
import express from "express";
const router = express.Router();
router.get(
  "/get-user-orders",
  isAuthenticated,
  hasUserAccount,
  ExpressRateLimitBypass({ windowMs: 60 * 1000, max: 60 }),
  getUserOrders
);
export default router;

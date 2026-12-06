// A cache write the first list missed: hdel is not set, del, incr or expire, and
// it changes state just the same.
import express from "express";
const router = express.Router();
router.get("/get-user-orders", isAuthenticated, hasUserAccount, getUserOrders);
export default router;

async function getUserOrders(req: any, res: any) {
  await redis.hdel("cart:" + req.user.id, req.query.item as string);
  return res.status(200).json({ ok: true });
}

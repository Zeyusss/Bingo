// A write reached through prisma.$transaction. The callback writes with `tx`, so
// a matcher that only looks for `prisma.<model>.<verb>` would pass this route.
import express from "express";
const router = express.Router();
router.get("/get-user-orders", isAuthenticated, hasUserAccount, getUserOrders);
export default router;

async function getUserOrders(req: any, res: any) {
  await prisma.$transaction(async (tx: any) => {
    await tx.userAnalytics.update({ where: { userId: req.user.id }, data: { seen: true } });
  });
  return res.status(200).json({ ok: true });
}

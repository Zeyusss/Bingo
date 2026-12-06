// The same write, with the check in the chain. The checker must accept this tree.
import express from "express";
const router = express.Router();
router.get(
  "/get-user-orders",
  isAuthenticated,
  hasUserAccount,
  requireBrowserOrigin,
  getUserOrders
);
export default router;

async function getUserOrders(req: any, res: any) {
  await prisma.userAnalytics.update({ where: { userId: req.user.id }, data: { seen: true } });
  return res.status(200).json({ ok: true });
}

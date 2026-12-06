// A GET that writes with nothing to answer for it: the handler updates a row and
// the route carries no origin check. `originBackstop` passes GET by design, so
// nothing else would catch this. Row 289.
import express from "express";
const router = express.Router();
router.get("/get-user-orders", isAuthenticated, hasUserAccount, getUserOrders);
export default router;

async function getUserOrders(req: any, res: any) {
  await prisma.userAnalytics.update({ where: { userId: req.user.id }, data: { seen: true } });
  return res.status(200).json({ ok: true });
}

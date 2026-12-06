import express from "express";
const router = express.Router();
// Registered before the base guard below, so Express runs it with no role check.
router.get("/early", isAuthenticated, getEarly);
router.use(isAdmin);
router.get("/late", isAuthenticated, getLate);
export default router;

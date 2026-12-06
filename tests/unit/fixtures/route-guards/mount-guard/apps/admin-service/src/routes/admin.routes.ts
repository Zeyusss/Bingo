import express from "express";
const router = express.Router();
router.get("/config", isAuthenticated, getConfig);
export default router;

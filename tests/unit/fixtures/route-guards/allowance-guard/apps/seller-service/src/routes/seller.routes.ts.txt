import express from "express";
const router = express.Router();
router.post("/create-review", isAuthenticated, createReview);
export default router;

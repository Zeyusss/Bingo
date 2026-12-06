import express from "express";
const router = express.Router();
router.get("/private-thing", privateThing);
export default router;

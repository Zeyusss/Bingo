import express from "express";
const router = express.Router();
router.post("/admin-dump-everything", dumpEverything);
export default router;

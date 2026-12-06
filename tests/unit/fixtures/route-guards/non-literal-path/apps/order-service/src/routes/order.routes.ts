import express from "express";
const router = express.Router();
const dumpPath = "/dump-everything";
router.get(dumpPath, dumpEverything);
export default router;

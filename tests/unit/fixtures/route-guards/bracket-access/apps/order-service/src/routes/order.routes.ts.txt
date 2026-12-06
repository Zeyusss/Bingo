import express from "express";
const router = express.Router();
router["post"]("/dump-everything", dumpEverything);
export default router;

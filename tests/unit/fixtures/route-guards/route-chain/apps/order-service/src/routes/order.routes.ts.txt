import express from "express";
const router = express.Router();
router.route("/dump-everything").get(dumpEverything);
export default router;

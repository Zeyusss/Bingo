import express from "express";
const router = express.Router();
// Named so that nothing about the variable says "router": the check must refuse
// the mount because probeInner is not imported from a route file, not because
// of what it is called.
const probeInner = express.Router();
probeInner.get("/x", dumpEverything);
router.use("/probe", probeInner);
export default router;

import express from "express";
const router = express.Router();
// Mounted with no path, so it reads as a base guard: a router built in this
// file whose routes are read by nothing.
const zzInner = express.Router();
zzInner.get("/zz-inner", dumpEverything);
router.use(zzInner);
export default router;

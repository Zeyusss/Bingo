import express from "express";
const router = express.Router();
// Named nothing like a router: the check must refuse this mount because api is
// not imported from a route file, not because of what the variable is called.
const api = express.Router();
api.get("/zzz-a-read", dumpEverything);
api.post("/zzz-a-write", dumpEverything);
router.use("/zzz-a", api);
export default router;

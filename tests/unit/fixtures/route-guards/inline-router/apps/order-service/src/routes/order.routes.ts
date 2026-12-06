import express from "express";
const router = express.Router();
const internalRouter = express.Router();
internalRouter.post("/dump-everything", dumpEverything);
router.use("/internal", internalRouter);
export default router;

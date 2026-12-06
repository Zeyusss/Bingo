import express from "express";
const router = express.Router();
// A mount whose second argument is not a bare identifier: the reader cannot
// follow it, so it must say so rather than skip the line.
router.use("/legacy", require("./legacy.routes").default);
export default router;

import express from "express";
const ordersRouter = express.Router();
ordersRouter.post("/dump-everything", dumpEverything);
export default ordersRouter;

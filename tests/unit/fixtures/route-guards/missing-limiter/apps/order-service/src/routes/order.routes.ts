// A state-changing route with its identity guard and nothing bounding it. Every
// other rule in this check is satisfied, so the only thing that can refuse this
// tree is the limiter rule.
import express, {Router} from "express";
import isAuthenticated from "@packages/middleware/isAuthenticated";

const router: Router = express.Router();

router.post("/limiter-probe", isAuthenticated, createThing);

export default router;

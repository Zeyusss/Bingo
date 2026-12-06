// DELIBERATELY UNGUARDED - do not fix this file.
//
// This tree is the negative control for the limiter rule in
// scripts/check-route-guards.js: the route has to register with no limiter, or
// the spec that proves the rule bites has nothing to bite on. CodeQL's
// js/missing-rate-limiting flags it for exactly that reason and is right to;
// that alert is a test fixture, not a finding, and the correct response is to
// dismiss it as such. Adding a limiter here, or a baseline entry covering it,
// deletes the proof.
// A state-changing route with its identity guard and nothing bounding it. Every
// other rule in this check is satisfied, so the only thing that can refuse this
// tree is the limiter rule.
import express, {Router} from "express";
import isAuthenticated from "@packages/middleware/isAuthenticated";

const router: Router = express.Router();

router.post("/limiter-probe", isAuthenticated, createThing);

export default router;

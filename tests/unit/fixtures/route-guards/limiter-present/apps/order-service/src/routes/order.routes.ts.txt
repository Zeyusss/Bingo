// The same route as missing-limiter, with a limiter written inline at the
// registration. This tree must pass the limiter rule; the pair is what proves the
// rule reads the registration rather than a name it happens to find nearby.
import express, {Router} from "express";
import { rateLimit } from "express-rate-limit";
import isAuthenticated from "@packages/middleware/isAuthenticated";

const router: Router = express.Router();

router.post(
  "/limiter-probe",
  isAuthenticated,
  rateLimit({windowMs: 60 * 1000, max: 5}),
  createThing,
);

export default router;

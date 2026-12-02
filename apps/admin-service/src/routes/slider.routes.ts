import express, { Router } from "express";
import { getActiveSliders } from "../controllers/active-sliders";

const router: Router = express.Router();

// Public endpoint to get active sliders for home page
router.get("/active", getActiveSliders);

export default router;

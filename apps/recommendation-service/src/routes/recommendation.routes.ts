import express, {Router} from "express";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { hasUserAccount } from "@packages/middleware/authorizeRoles";
import { getRecommendedProducts } from "../controllers/recommendation";

const router: Router = express.Router();

router.get("/get-recommendation-products",isAuthenticated,hasUserAccount,getRecommendedProducts);

export default router;
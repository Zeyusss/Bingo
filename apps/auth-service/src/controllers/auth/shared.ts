import Stripe from "stripe";
import { createLogger } from "@packages/utils/logs/structured-logger";

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2025-06-30.basil",
});

export const logger = createLogger("auth-service");

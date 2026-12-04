import Stripe from "stripe";
import { createLogger } from "@packages/libs/logs/structured-logger";

// No apiVersion on purpose: the SDK sends the API version it was built for,
// so an upgrade moves both together instead of leaving a stale pin behind.
export const stripe: Stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export const logger = createLogger("auth-service");

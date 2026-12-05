import Stripe from "stripe";
import { stripeClientOptions } from "@packages/libs/stripe/client";
import { createLogger } from "@packages/libs/logs/structured-logger";

// Pinned: an SDK bump must not migrate the API under every call site
// unreviewed. See packages/libs/stripe/api-version.ts.
export const stripe: Stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, stripeClientOptions());

export const logger = createLogger("auth-service");

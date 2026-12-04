import Stripe from "stripe";
import { STRIPE_API_VERSION } from "@packages/libs/stripe/api-version";
import { createLogger } from "@packages/libs/logs/structured-logger";

// Pinned: an SDK bump must not migrate the API under every call site
// unreviewed. See packages/libs/stripe/api-version.ts.
export const stripe: Stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: STRIPE_API_VERSION,
});

export const logger = createLogger("auth-service");

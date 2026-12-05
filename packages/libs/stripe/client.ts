import { STRIPE_API_VERSION } from "./api-version";

/**
 * Options for every Stripe client in the services.
 *
 * The API version is pinned in one place, so an SDK bump cannot migrate the API
 * under every call site unreviewed.
 *
 * The host/port/protocol override exists so an end-to-end run can point the
 * services at a local stub. A refund is the one money path that cannot be
 * exercised against the real API without moving money, and until this existed
 * nothing ran it for real: the tests only covered the arithmetic. Unset - which
 * is every environment but the E2E job - this is the real Stripe API.
 */
// Stripe's SDK waits 80 seconds by default and retries twice, which is fine for
// a background job and wrong for anything a webhook awaits: Stripe gives a
// delivery about 20 seconds, so a slow provider call used to hold a delivery
// open past the point where Stripe retries it, and that retry then raced the
// delivery still running.
//
// This timeout bounds one request, not the handler. The refund path makes two
// provider calls - it reads the intent before it can build the refund - and each
// of those can spend its own retry, so the handler's ceiling is two calls, about
// 8.5 seconds each and about 17 for the pair. Sizing this for a single call at 8
// seconds put the handler at 23.5 seconds measured, past the window it exists to
// fit inside. 4 seconds is what makes the pair fit.
export const STRIPE_TIMEOUT_MS = 4_000;
export const STRIPE_MAX_RETRIES = 1;

export const stripeClientOptions = () => {
  const host = process.env.STRIPE_API_HOST;
  const base = {
    apiVersion: STRIPE_API_VERSION,
    timeout: STRIPE_TIMEOUT_MS,
    maxNetworkRetries: STRIPE_MAX_RETRIES,
  } as const;
  if (!host) return base;
  // The override exists for the end-to-end run, which talks to a stub and holds
  // no real secret. In a live process it can only do harm: a stray variable in a
  // container would point the service at something else while it still signs
  // requests with the real key, and every charge and refund would go there.
  // Refusing here makes that a startup failure with a name, not a silent reroute.
  const env = process.env.NODE_ENV;
  if (env !== "development" && env !== "test") {
    throw new Error(
      `STRIPE_API_HOST is set while NODE_ENV is ${env ?? "(unset)"}: refusing to point a Stripe client at a non-production host outside development or test.`,
    );
  }
  return {
    ...base,
    host,
    port: Number(process.env.STRIPE_API_PORT ?? 443),
    protocol: (process.env.STRIPE_API_PROTOCOL as "http" | "https") ?? "https",
  };
};

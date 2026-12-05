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
export const stripeClientOptions = () => {
  const host = process.env.STRIPE_API_HOST;
  const base = { apiVersion: STRIPE_API_VERSION } as const;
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

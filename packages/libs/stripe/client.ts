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
  return {
    ...base,
    host,
    port: Number(process.env.STRIPE_API_PORT ?? 443),
    protocol: (process.env.STRIPE_API_PROTOCOL as "http" | "https") ?? "https",
  };
};

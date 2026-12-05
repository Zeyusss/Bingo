// Which failed requests may be sent again.
//
// A retry is only ever safe for a request that cannot change anything. A write
// that timed out may have been carried out with only its answer lost, so a second
// attempt could refund twice, cancel twice or place a second order. That is why
// the method decides, before the status is even looked at.
//
// Both consoles' request managers and the buyer app's axios interceptor use this
// one predicate, so the rule cannot drift between them: admin-ui clicks refunds
// and cancels, seller-ui clicks resends and cancels, and user-ui is where a
// buyer places and cancels orders.

const RETRYABLE_STATUSES = [408, 429];

/** Only reads may be retried. Anything else can have changed state. */
export const canRetryMethod = (
  config?: { method?: string } | null,
): boolean => {
  const method = String(config?.method || "GET").toUpperCase();
  return method === "GET" || method === "HEAD";
};

/**
 * A read that failed in a way that is worth one more try: a 5xx, a rate limit, a
 * request timeout, or no response at all (the connection was lost or the gateway
 * gave up). A write never qualifies.
 */
export const isRetryableRequest = (
  error?: { response?: { status?: number } } | null,
  config?: { method?: string } | null,
): boolean => {
  if (!canRetryMethod(config)) return false;
  const status = error?.response?.status;
  if (status == null) return true;
  return status >= 500 || RETRYABLE_STATUSES.includes(status);
};

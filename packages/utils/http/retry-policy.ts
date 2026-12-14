// Which failed requests may be sent again.
//
// A retry is only ever safe for a request that cannot change anything. A write
// that timed out may have been carried out with only its answer lost, so a second
// attempt could refund twice, cancel twice or place a second order. That is why
// the method decides, before the status is even looked at.
//
// A 429 is deliberately not on the list, and that is a decision about the server
// rather than about the method. A rate limit here is a fixed window keyed by the
// caller and the route, and the refusal says how much of the window is left
// (Retry-After, or RateLimit-Reset where a route sends only the standard headers).
// A second send inside that window cannot be answered - it is refused again - and
// every refusal is a request the limiter counted, so the retry spends the allowance
// the window was holding for the caller it just refused. Measured on the case route's
// thirty-an-hour buyer bucket: one page load cost four of the thirty, so the page that
// was refused made its own refusal worse and the eighth load in the hour was the last
// one answered. The wait belongs to the reader, not to a timer behind it: a caller
// that owns its own retries waits the number the server named and counts the refusals
// itself, as the payment page's settle poll does.
//
// Both consoles' request managers and the buyer app's axios interceptor use this
// one predicate, so the rule cannot drift between them: admin-ui clicks refunds
// and cancels, seller-ui clicks resends and cancels, and user-ui is where a
// buyer places and cancels orders.

const RETRYABLE_STATUSES = [408];

/** Only reads may be retried. Anything else can have changed state. */
export const canRetryMethod = (
  config?: { method?: string } | null,
): boolean => {
  const method = String(config?.method || "GET").toUpperCase();
  return method === "GET" || method === "HEAD";
};

/**
 * A read that failed in a way that is worth one more try: a 5xx, a request timeout, or
 * no response at all (the connection was lost or the gateway gave up). A write never
 * qualifies, and neither does a refusal: a 429 is the server saying it will not answer
 * this request for a while, and an immediate resend cannot help - it is refused again.
 * Sending it after the wait the server names would be answered, and that wait is the rest
 * of the window: a minute on the api routes, an hour on the case route, which is too long
 * to hold a reader on a page that cannot load. The one caller that owns its own window
 * waits it itself and counts the refusals.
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

/**
 * The same rule one layer up, for a query client: may this query be sent again after
 * this failure, given the budget its caller wants for everything else. A 429 spends
 * none of that budget - the status list above says why, and a query layer is the worse
 * place to spend it, because React Query's own backoff is a second or two while the
 * window a refusal names is a minute or an hour. Every console and the buyer app call
 * this rather than writing their own count, so a query cannot quietly reintroduce the
 * retry the interceptor stopped making.
 */
export const mayRetryQuery = (
  failureCount: number,
  error?: { response?: { status?: number } } | null,
  budget = 0,
): boolean => {
  if (error?.response?.status === 429) return false;
  return failureCount < budget;
};

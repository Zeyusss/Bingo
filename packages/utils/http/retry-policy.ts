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

/**
 * The codes the api gateway writes when the service behind it did not answer at all
 * (`apps/api-gateway/src/proxy-errors.ts`, which imports these so the two cannot drift).
 *
 * They exist because a gateway failure looks exactly like a route's decision: a 502 or a 504
 * with a body, a code and a sentence written for the reader. It is the opposite - nothing
 * behind the gateway answered, and a 504 is the timeout a retry exists for. A rule that read
 * only "the body carries a sentence" would call an outage a decision and stop retrying exactly
 * when retrying is the right thing, so the class is named here and every predicate asks it
 * before it asks anything about prose.
 */
// The package's own catch-all sentences, imported rather than copied: this file asks whether a
// code is one of them, and the list of four lives in the module that owns those sentences.
import { isGenericServerCode, isGenericServerMessage } from "@packages/error-handler/generic-messages";

export const UPSTREAM_UNREACHABLE_CODE = "upstream_unreachable";
export const UPSTREAM_TIMEOUT_CODE = "upstream_timeout";

/**
 * The shape every predicate in this file is asked about: an axios-style failure, where `data` may
 * carry a `code`, a `message`, both, or neither.
 *
 * Named once because it was widened inline twice and wanted a third: a signature naming only one
 * of the two keys is narrower than the values it is actually asked about, and TypeScript reports
 * that at the call site rather than at the definition. One type closes the class of error; a
 * fourth inline widening would not.
 */
export type HttpErrorLike =
  | {
      response?: { status?: number; data?: { code?: unknown; message?: unknown } };
      code?: string;
      /** The Error's own message. Nothing in this file reads it; it is here because the values
       * passed in are Errors, and a type that rejects them sends callers to `as any`. */
      message?: string;
    }
  | null
  | undefined;

/**
 * Whether this failure is a route's decision about the request rather than a blip.
 *
 * Three readers ask this, and they are asking the same question about the same failure: the retry
 * rule below, which sends the request again or does not; `breakerCountsFailure` in the seller
 * console's request manager, which decides whether the failure counts toward the pause; and
 * `mayRetryQuery` below, which decides whether a query client spends another attempt on it. A
 * failure that is a decision gets no retry, no pause and no second attempt - asking again, or
 * waiting, cannot change an answer - so a change here moves all three, and they are read
 * together.
 *
 * The marker is the body's `code`, not its prose. A route that decided something writes one -
 * `RECORD_UNREADABLE`, `WALLET_FIGURES_UNREADABLE`, `HAND_PAYOUT_REFERENCE_REQUIRED` - and a
 * gateway failure writes one too, which is why that class is asked about first and escapes to
 * transient.
 *
 * Prose is deliberately not the test. Two specs written before this rule existed, at two layers,
 * both assert that a 500 carrying an arbitrary body message IS repeated:
 * `tests/unit/mutation-single-attempt.spec.ts` (`{message: "boom"}`, a read is repeated) and
 * `tests/ui/click-flows.mjs:462-479` (`reads >= 3` in a real browser, against the real request
 * manager). That is the system's existing contract, and an earlier version of this change read the
 * sentence instead and broke it. A route that writes a deliberate sentence with no code is
 * therefore retried, exactly as before; if that ever needs to change, the honest fix is for that
 * route to emit a code.
 */
export const hasRouteCode = (error?: HttpErrorLike): boolean => {
  const code = error?.response?.data?.code;
  if (typeof code !== "string" || code.trim() === "") return false;
  // A code that is one of the package's own catch-all sentences is not a marker either. The
  // prose rule already exempted them - "Internal Server Error" says nothing a reader can act on,
  // so it stays retryable - and a code carrying the same words is the same non-answer arriving
  // through the other field. Read as a marker it would end the retry and stop the breaker
  // learning anything, which is the pair the catch-alls exist to prevent: a generic message with
  // a dead end. Exact match, through the package's own predicate, because the list of four lives
  // there and a second copy of it is how two readers come apart.
  //
  // The same exemption in the code's other spelling: `INTERNAL_SERVER_ERROR` is the name these
  // sentences go by, it is written as a code in this tree, and read as a marker it is the pair
  // above - a generic message with a dead end, and a breaker that never counts the failure.
  return !isGenericServerMessage(code) && !isGenericServerCode(code);
};

export const isUpstreamFailure = (error?: HttpErrorLike): boolean => {
  const status = error?.response?.status;
  if (status == null || status < 500) return false;
  const code = error?.response?.data?.code;
  return code === UPSTREAM_UNREACHABLE_CODE || code === UPSTREAM_TIMEOUT_CODE;
};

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
  error?: HttpErrorLike,
  config?: { method?: string } | null,
): boolean => {
  if (!canRetryMethod(config)) return false;
  const status = error?.response?.status;
  if (status == null) return true;
  // A 5xx that carries a sentence the route wrote is an answer, not a blip, and sending the
  // same request again asks a question the server has already answered: the row is still
  // corrupt, the balance still cannot be priced. Measured on the withdrawals page at
  // c90fc6ef with one ledger row corrupted - three reads, each retried three times here and
  // once more by the query layer, spent about twenty seconds before the page could say
  // anything, and the retries themselves tripped the request manager's circuit breaker,
  // whose own sentence then replaced the route's answer. The package's four catch-alls
  // ("Internal Server Error", "Internal server error", "Database error", "Service
  // unavailable") are not a route's answer: they say nothing a reader can act on, so they
  // stay retryable - and they are no longer left alone: the breaker counts them, which is the
  // remedy for a blip that repeats.
  // The gateway saying the service is down outranks the marker: its body carries a code, and a
  // retry is exactly what that failure wants.
  if (isUpstreamFailure(error)) return true;
  // A route that wrote a code decided something about this request, so asking again asks the same
  // question. A 5xx with prose and no code is not a decision and stays retryable.
  if (hasRouteCode(error)) return false;
  return status >= 500 || RETRYABLE_STATUSES.includes(status);
};

/**
 * The same rule one layer up, for a query client: may this query be sent again after
 * this failure, given the budget its caller wants for everything else.
 *
 * The request manager owns the per-request count: it decides how many times one send is repeated,
 * and this layer spends its budget only on the failure the manager handed back. The two numbers
 * are not the same kind of number - the manager's budget is repeats, so a budget of three is four
 * sends, while this layer's budget is attempts, so a budget of three is three sends of the same
 * request - and one read therefore costs at most (1 + the manager's repeats) x this layer's
 * attempts. tests/unit/retry-attempt-total.spec.ts pins that product for a 500 carrying a
 * catch-all code. A 429 spends
 * none of that budget - the status list above says why, and a query layer is the worse
 * place to spend it, because React Query's own backoff is a second or two while the
 * window a refusal names is a minute or an hour. Every console and the buyer app call
 * this rather than writing their own count, so a query cannot quietly reintroduce the
 * retry the interceptor stopped making.
 */
export const mayRetryQuery = (
  failureCount: number,
  error?: HttpErrorLike,
  budget = 0,
): boolean => {
  if (error?.response?.status === 429) return false;
  // The same rule one layer up: a route that answered with its own sentence has decided, so
  // the query layer must not spend its budget asking again. Without this the manager's rule
  // would be undone by React Query's own retry, which is how the page's reads were attempted
  // eight times over a failure the first answer had already settled.
  if (isUpstreamFailure(error)) return failureCount < budget;
  if (hasRouteCode(error)) return false;
  return failureCount < budget;
};

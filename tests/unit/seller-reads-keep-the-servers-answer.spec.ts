// What a seller's page is handed when one of its reads fails, and what a route's answer means
// to the two layers that retry.
//
// The withdrawals page decides whether a failure is a dead end by reading the code the server
// sent (`readRefusalOf`, withdrawals/page.tsx:784-817): `RECORD_UNREADABLE` means a stored row
// could not be read, so a retry cannot clear it and the panel offers no control rather than a
// Try again that cannot work. That decision is only as good as the error that reaches it.
//
// Measured on the live stack at c90fc6ef with one ledger row corrupted: the seller got a toast
// carrying the sentence, then a page of dashes for about twenty seconds, then a panel with the
// fallback line and an enabled Try again. Driving the real manager with a transport that
// rejected with the route's own 500 body produced, for all six reads:
//
//   firstMessages: ["Circuit breaker is OPEN - service temporarily unavailable", x6]
//   firstHasResponse: [false, x6]
//   firstCodes: [null, x6]
//
// So the route's answer was thrown away twice over: the retries spent the twenty seconds, and
// the breaker's own sentence replaced the answer the page needed. Both rules are pinned here.
import { readFileSync } from "fs";
import { join } from "path";
import {
  isRetryableRequest,
  mayRetryQuery,
} from "@packages/utils/http/retry-policy";
import {
  breakerCountsFailure,
  rejectionFor,
} from "../../apps/seller-ui/src/utils/requestManager";

const routeAnswer = () => ({
  response: {
    status: 500,
    data: {
      status: "error",
      message:
        "Something on our side could not be read, so this could not be completed. Nothing has changed on your account.",
      code: "RECORD_UNREADABLE",
    },
  },
});

// The four sentences the error-handler package writes when it has nothing specific to say.
// They are not a route's answer: they say nothing a reader can act on, so they stay retryable.
const genericAnswer = (message: string) => ({ response: { status: 500, data: { message } } });

describe("a 5xx that carries the route's own sentence", () => {
  it("is not sent again, because the server has already answered the question", () => {
    expect(isRetryableRequest(routeAnswer(), { method: "GET" })).toBe(false);
    expect(isRetryableRequest(routeAnswer(), { method: "HEAD" })).toBe(false);
  });

  it("keeps the package's catch-all sentences retryable, because they answer nothing", () => {
    for (const sentence of [
      "Internal Server Error",
      "Internal server error",
      "Database error",
      "Service unavailable",
    ]) {
      expect(isRetryableRequest(genericAnswer(sentence), { method: "GET" })).toBe(true);
    }
    // No body at all is the transient class too: a gateway or a crash with nothing to say.
    expect(isRetryableRequest({ response: { status: 500 } }, { method: "GET" })).toBe(true);
    expect(isRetryableRequest({ code: "ERR_NETWORK" }, { method: "GET" })).toBe(true);
  });

  it("leaves the rest of the rule alone: a 429 is still refused and a write is never repeated", () => {
    expect(isRetryableRequest({ response: { status: 429 } }, { method: "GET" })).toBe(false);
    expect(isRetryableRequest(routeAnswer(), { method: "POST" })).toBe(false);
    expect(isRetryableRequest({ response: { status: 408 } }, { method: "GET" })).toBe(true);
  });

  it("is not asked again by the query layer either, which is where the second retry came from", () => {
    expect(mayRetryQuery(0, routeAnswer(), 3)).toBe(false);
    expect(mayRetryQuery(0, genericAnswer("Database error"), 3)).toBe(true);
    expect(mayRetryQuery(0, { response: { status: 429 } }, 3)).toBe(false);
    expect(mayRetryQuery(3, genericAnswer("Database error"), 3)).toBe(false);
  });
});

describe("what the request manager counts and what it hands back", () => {
  it("does not count a failure the server answered toward the breaker", () => {
    // An HTTP answer, of any status, proves the service is reachable - which is the only thing a
    // breaker asks. Counting these is how one corrupt row opened it: five answered failures in
    // sixty seconds, from three reads that retry.
    expect(breakerCountsFailure(routeAnswer())).toBe(false);
    expect(breakerCountsFailure({ response: { status: 503 } })).toBe(false);
  });

  it("still counts the failures a breaker exists for", () => {
    expect(breakerCountsFailure({ code: "ERR_NETWORK" })).toBe(true);
    expect(breakerCountsFailure({ code: "ECONNABORTED", message: "timeout of 30000ms exceeded" })).toBe(true);
    expect(breakerCountsFailure(undefined)).toBe(true);
  });

  it("hands a refused retry the answer the server gave, not the breaker's sentence", () => {
    const answer = routeAnswer();
    expect(rejectionFor(answer, new Error("Circuit breaker is OPEN"))).toBe(answer);
    // The page reads `response.data.code` off this, so the code has to survive.
    expect((rejectionFor(answer, null) as any).response.data.code).toBe("RECORD_UNREADABLE");
  });

  it("falls back to an error that names the breaker, never one that reads as a route's answer", () => {
    const breakerError: any = new Error("Circuit breaker is OPEN - service temporarily unavailable");
    breakerError.code = "CIRCUIT_BREAKER_OPEN";
    const handed = rejectionFor(undefined, breakerError);
    expect(handed).toBe(breakerError);
    // No `response` on it: a page must not be able to read a code off something we made up.
    expect(handed.response).toBeUndefined();
    expect(handed.message).toMatch(/Circuit breaker is OPEN/);
  });

  it("is wired into the manager at the three places that matter", () => {
    const source = readFileSync(
      join(__dirname, "../../apps/seller-ui/src/utils/requestManager.ts"),
      "utf8",
    );
    // The answer is kept on the request across a re-queue...
    expect(source).toContain("request.lastError = error;");
    // ...the breaker is told whether the server answered...
    expect(source).toContain("this.recordRequestResult(false, !breakerCountsFailure(error));");
    // ...and a short-circuited retry rejects with the answer it already has.
    expect(source).toContain("reject(rejectionFor(request.lastError, error));");
    // The threshold itself is unchanged: five counted failures in the window still opens it.
    expect(source).toContain("this.failureCount >= this.circuitConfig.failureThreshold");
  });
});

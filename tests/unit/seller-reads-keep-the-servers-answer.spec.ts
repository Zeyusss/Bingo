// What a seller's page is handed when one of its reads fails, and what a route's answer means to
// the two layers that retry.
//
// The withdrawals page decides whether a failure is a dead end by reading the code the server
// sent (`readRefusalOf`, withdrawals/page.tsx:784-817): `RECORD_UNREADABLE` means a stored row
// could not be read, so a retry cannot clear it and the panel offers no control rather than a Try
// again that cannot work. That decision is only as good as the error that reaches it.
//
// Measured on the live stack at c90fc6ef with one ledger row corrupted: the seller got a toast
// carrying the sentence, then a page of dashes for about twenty seconds, then a panel with the
// fallback line and an enabled Try again. Driving the real manager with a transport that rejected
// with the route's own 500 body produced, for all six reads:
//
//   firstMessages: ["Circuit breaker is OPEN - service temporarily unavailable", x6]
//   firstHasResponse: [false, x6]
//   firstCodes: [null, x6]
//
// So the route's answer was thrown away twice over: the retries spent the twenty seconds, and the
// breaker's own sentence replaced the answer the page needed.
//
// **The marker is the code, not the prose.** An earlier version of this change read the body's
// message and treated any non-catch-all sentence as a decision. Two specs written before this work
// say the contract is the other way round, at two layers: `mutation-single-attempt.spec.ts` throws
// `{message: "boom"}` and asserts a read is repeated, and `tests/ui/click-flows.mjs:462-479` stubs
// the same body and asserts `reads >= 3` in a real browser. A 500 with prose and no code is
// therefore retryable, as it always was; a 500 that carries a code is a decision.
import { readFileSync } from "fs";
import { join } from "path";
import {
  hasRouteCode,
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
        "Something on our side could not be read, so this could not be completed. We cannot confirm what changed on your account, and trying again will not clear it: a record has to be repaired, so please contact support.",
      code: "RECORD_UNREADABLE",
    },
  },
});

// Prose and no code: the shape both pre-existing witnesses use.
const proseOnly = (message = "boom") => ({ response: { status: 500, data: { message } } });

describe("a 5xx that carries a route's code", () => {
  it("is not sent again, because the server has already answered the question", () => {
    expect(hasRouteCode(routeAnswer())).toBe(true);
    expect(isRetryableRequest(routeAnswer(), { method: "GET" })).toBe(false);
    expect(isRetryableRequest(routeAnswer(), { method: "HEAD" })).toBe(false);
    expect(mayRetryQuery(0, routeAnswer(), 3)).toBe(false);
  });

  it("is a decision even when the code is not one this page knows", () => {
    expect(isRetryableRequest({ response: { status: 500, data: { code: "SOMETHING_ELSE" } } }, { method: "GET" })).toBe(false);
    // A blank code is no marker at all.
    expect(hasRouteCode({ response: { status: 500, data: { code: "   " } } })).toBe(false);
  });
});

describe("a 5xx with prose and no code", () => {
  it("is still repeated at both layers, which is the contract two existing specs assert", () => {
    // `mutation-single-attempt.spec.ts` (unit, all three apps) and `tests/ui/click-flows.mjs`
    // (a real browser against the real manager). Reading the prose broke both.
    expect(isRetryableRequest(proseOnly(), { method: "GET" })).toBe(true);
    expect(mayRetryQuery(0, proseOnly(), 3)).toBe(true);
    // The budget still binds.
    expect(mayRetryQuery(3, proseOnly(), 3)).toBe(false);
  });

  it("keeps the package's catch-all sentences retryable too, since none of them carries a code", () => {
    for (const sentence of [
      "Internal Server Error",
      "Internal server error",
      "Database error",
      "Service unavailable",
    ]) {
      expect(isRetryableRequest(proseOnly(sentence), { method: "GET" })).toBe(true);
    }
    expect(isRetryableRequest({ response: { status: 500 } }, { method: "GET" })).toBe(true);
    expect(isRetryableRequest({ code: "ERR_NETWORK" }, { method: "GET" })).toBe(true);
  });

  it("leaves the rest of the rule alone: a 429 is refused and a write is never repeated", () => {
    expect(isRetryableRequest({ response: { status: 429 } }, { method: "GET" })).toBe(false);
    expect(isRetryableRequest(routeAnswer(), { method: "POST" })).toBe(false);
    expect(isRetryableRequest({ response: { status: 408 } }, { method: "GET" })).toBe(true);
  });
});

describe("a gateway failure, which carries a code and is still not a decision", () => {
  // `apps/api-gateway/src/proxy-errors.ts` answers an upstream failure with a status, a code and a
  // sentence, so it carries a code like a route's answer does. It is the opposite: nothing behind
  // the gateway answered, and a 504 is the timeout a retry exists for.
  const gateway = (status: number, code: string, message: string) => ({
    response: { status, data: { status: "error", code, message } },
  });
  const unreachable = gateway(
    502,
    "upstream_unreachable",
    "The server could not be reached. This request changed nothing.",
  );
  const timedOut = gateway(
    504,
    "upstream_timeout",
    "The server took too long to answer. Try again in a moment.",
  );

  it("stays retryable at both layers, because the service behind it did not answer", () => {
    for (const error of [unreachable, timedOut]) {
      expect(isRetryableRequest(error, { method: "GET" })).toBe(true);
      expect(mayRetryQuery(0, error, 3)).toBe(true);
      expect(mayRetryQuery(3, error, 3)).toBe(false);
    }
  });

  it("counts toward the breaker, because an unreachable upstream is the outage it exists for", () => {
    expect(breakerCountsFailure(unreachable)).toBe(true);
    expect(breakerCountsFailure(timedOut)).toBe(true);
  });

  it("counts a 500 whose code is a catch-all name, so the breaker hears the outage", () => {
    // The breaker asks the same predicate the retry rule does. A code that is one of the package's
    // own catch-all names is not a route's decision, so this failure has to reach the breaker -
    // without it a service answering this code is invisible to the pause that exists for it, and
    // the reader gets a generic message with a dead end.
    const named = { response: { status: 500, data: { code: "INTERNAL_SERVER_ERROR" } } };
    expect(breakerCountsFailure(named)).toBe(true);
    expect(isRetryableRequest(named, { method: "GET" })).toBe(true);
    // A route's own code still is a decision, at both readers.
    const decided = { response: { status: 500, data: { code: "RECORD_UNREADABLE" } } };
    expect(breakerCountsFailure(decided)).toBe(false);
    expect(isRetryableRequest(decided, { method: "GET" })).toBe(false);
  });

  it("is still never repeated when the method may have changed something", () => {
    expect(isRetryableRequest(unreachable, { method: "POST" })).toBe(false);
  });
});

describe("what the request manager counts and what it hands back", () => {
  it("does not count a failure the route marked as its own, and does count the rest", () => {
    // A 5xx carrying the route's code is that route's decision about this request: counting it is
    // how one corrupt row opened the breaker, five answered failures in sixty seconds from three
    // reads that retry. Prose without a code is not a decision and still counts; a 4xx is a
    // decision about the request either way.
    expect(breakerCountsFailure(routeAnswer())).toBe(false);
    expect(breakerCountsFailure(proseOnly())).toBe(true);
    expect(breakerCountsFailure({ response: { status: 503 } })).toBe(true);
    expect(breakerCountsFailure({ response: { status: 409, data: { message: "A case owns this refund." } } })).toBe(false);
    expect(breakerCountsFailure({ response: { status: 429, data: { message: "You have tried to withdraw ten times this hour." } } })).toBe(false);
    // A code that is one of the package's four catch-all sentences is not a decision either, so it
    // counts toward the pause: a pause is the remedy for a blip, and reading that sentence as a
    // marker left the breaker with nothing to count for the failures it exists for. This is the
    // breaker half of the retry rule's exemption, in the spec that pins the breaker.
    expect(breakerCountsFailure({ response: { status: 500, data: { code: "Database error" } } })).toBe(true);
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
    expect(source).toContain("request.lastError = error;");
    expect(source).toContain("this.recordRequestResult(false, !breakerCountsFailure(error));");
    expect(source).toContain("reject(rejectionFor(request.lastError, error));");
    expect(source).toContain("this.failureCount >= this.circuitConfig.failureThreshold");
  });
});

describe("the breaker's window", () => {
  it("is measured from the last failure it counted, not from an answer it ignored", () => {
    const { requestManager: manager } = require("../../apps/seller-ui/src/utils/requestManager");
    let now = 0;
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      for (let i = 0; i < 4; i++) {
        (manager as any).recordRequestResult(false, !breakerCountsFailure({ code: "ERR_NETWORK" }));
      }
      now = 50_000;
      (manager as any).recordRequestResult(false, !breakerCountsFailure(routeAnswer()));
      now = 105_000;
      expect((manager as any).isRequestAllowed()).toBe(true);
      (manager as any).recordRequestResult(false, !breakerCountsFailure({ code: "ERR_NETWORK" }));
      expect((manager as any).isRequestAllowed()).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
});

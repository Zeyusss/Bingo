import { readFileSync } from "fs";
import { join } from "path";

// The seller UI's retry behaviour is wired through a query hook, an axios
// interceptor and a guard, so these pin the parts that must not drift: a dead
// server has to become a message a person can act on, quickly, and say it once.
const read = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8");

const useSeller = read("apps/seller-ui/src/hooks/useSeller.tsx");
const axiosInstance = read("apps/seller-ui/src/utils/axiosInstance.tsx");
const authGuard = read("apps/seller-ui/src/shared/components/AuthGuard.tsx");

describe("seller UI retry behaviour", () => {
  it("caps the transport retries on the call that gates the page", () => {
    // The request manager retries three times with backoff by default, which on a
    // dead server is ten seconds of spinner before the person is told anything.
    expect(useSeller).toContain("retries: 1");
    expect(useSeller).toMatch(/retry: 1,/);
  });

  it("hands the error out, so the guard can say what failed", () => {
    expect(useSeller).toMatch(/isError,\s*\n\s*error,/);
    expect(useSeller).toContain("return { seller, isLoading, isError, error, isFetching, refetch, logout };");
  });

  it("tells an unreachable server apart from a slow one and from an answer with an error", () => {
    expect(authGuard).toContain("const unreachable = !failure.response && !timedOut;");
    expect(authGuard).toContain("Can't reach the server");
    expect(authGuard).toContain("The server is taking too long");
    expect(authGuard).toContain("onRetry={() => refetch()}");
    // The retry button says it is working, instead of looking dead while the
    // refetch runs.
    expect(authGuard).toContain("busy={isFetching}");
  });

  it("shows the server-error toast once per window instead of once per attempt", () => {
    expect(axiosInstance).toContain("lastServerErrorToastAt");
    expect(axiosInstance).toMatch(/currentTime - lastServerErrorToastAt > SERVER_ERROR_TOAST_WINDOW_MS/);
    expect(axiosInstance).toContain("lastServerErrorToastAt = currentTime;");
  });
});

describe("which failures a request may be repeated after", () => {
  const { mayRepeat, retryBudgetFor } = require("../../apps/seller-ui/src/utils/requestManager");

  it("repeats an idempotent method whatever the failure", () => {
    expect(mayRepeat("GET", { response: { status: 500 } }, false)).toBe(true);
    expect(mayRepeat("put", { response: { status: 500 } }, false)).toBe(true);
  });

  it("does not repeat a POST or DELETE the server answered", () => {
    // A create that was carried out and then answered with a 500 must not be
    // sent again: that is how one product becomes two.
    expect(mayRepeat("POST", { response: { status: 500 } }, false)).toBe(false);
    expect(mayRepeat("DELETE", { response: { status: 502 } }, false)).toBe(false);
  });

  it("does repeat a POST that never reached the server", () => {
    expect(mayRepeat("POST", { code: "ECONNREFUSED" }, false)).toBe(true);
    expect(mayRepeat("POST", { code: "ENOTFOUND" }, false)).toBe(true);
    expect(mayRepeat("POST", { code: "EAI_AGAIN" }, false)).toBe(true);
  });

  it("honours a caller that chose its own retry count", () => {
    expect(mayRepeat("POST", { response: { status: 500 } }, true)).toBe(true);
    expect(retryBudgetFor({ retries: 2, explicitRetries: true }, "POST", { response: { status: 500 } }, 3)).toBe(2);
    expect(retryBudgetFor({ retries: 0, explicitRetries: true }, "GET", { response: { status: 500 } }, 3)).toBe(0);
  });

  it("gives a POST no budget for an answered failure and a full one for an unsent request", () => {
    expect(retryBudgetFor({}, "POST", { response: { status: 500 } }, 3)).toBe(0);
    expect(retryBudgetFor({}, "POST", { code: "ECONNREFUSED" }, 3)).toBe(3);
    expect(retryBudgetFor({}, "GET", { response: { status: 503 } }, 3)).toBe(3);
  });
});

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

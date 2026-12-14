// The double that makes a new limiter constant need no second declaration.
//
// The defect it replaces: `checkout-personalization-http.spec.ts` hand-listed every constant the
// routes file reads at import time, so adding `CASE_BUYER_READ_LIMIT` failed the import rather
// than an assertion and the whole suite stopped running. The fix is that constants are read from
// the module itself, and these cases are the guard on that being true rather than intended.
import { rateLimiterModuleDouble } from "../helpers/rate-limiter-module-double";


describe("rateLimiterModuleDouble", () => {
  it("hands back a constant the double has never heard of, by identity", () => {
    // The whole point: a constant added to the module tomorrow is mocked because it exists.
    const constant = { prefix: "order-case-something-new", windowMs: 60_000, max: 7 };
    const doubled = rateLimiterModuleDouble({ A_NEW_LIMIT: constant });

    expect(doubled.A_NEW_LIMIT).toBe(constant);
  });

  it("keeps the real key generator, because its behaviour is what a spec measures", () => {
    const keyOf = (req: { ip: string }) => `ip-${req.ip}`;
    const doubled = rateLimiterModuleDouble({ ADMIN_CASE_ADDRESS_KEY: keyOf });

    expect(doubled.ADMIN_CASE_ADDRESS_KEY).toBe(keyOf);
  });

  it("turns a limiter instance into a passthrough", () => {
    const doubled = rateLimiterModuleDouble({ couponRateLimiter: jest.fn() });
    const next = jest.fn();

    (doubled.couponRateLimiter as any)({}, {}, next);

    expect(next).toHaveBeenCalled();
  });

  it("turns a factory into something that returns a passthrough", () => {
    const doubled = rateLimiterModuleDouble({ createRateLimiter: jest.fn() });
    const next = jest.fn();

    const built = (doubled.createRateLimiter as any)({ windowMs: 1 });
    built({}, {}, next);

    expect(next).toHaveBeenCalled();
  });

  it("does not break the import on a function export it has never seen", () => {
    // A new function export is the other half of the risk. It cannot be read from the module - a
    // real limiter talks to Redis - so it becomes a passthrough rather than throwing at import,
    // which is the failure mode this file exists to remove.
    const doubled = rateLimiterModuleDouble({ someNewLimiter: jest.fn() });
    const next = jest.fn();

    (doubled.someNewLimiter as any)({}, {}, next);

    expect(next).toHaveBeenCalled();
  });

  it("covers the real module: every export it has today is doubled", () => {
    const actual = require("../../apps/order-service/src/middleware/rateLimiter");
    const doubled = rateLimiterModuleDouble(actual);

    expect(Object.keys(doubled).sort()).toEqual(Object.keys(actual).sort());
    // And the constants are the module's own, so a spec reading one reads what the route reads.
    expect(doubled.CASE_BUYER_READ_LIMIT).toBe(actual.CASE_BUYER_READ_LIMIT);
    expect(doubled.CASE_BUYER_LIMIT).toBe(actual.CASE_BUYER_LIMIT);
  });

  it("is what the personalization spec now uses, so the hand-list cannot come back", () => {
    const source = require("fs").readFileSync(
      require("path").join(__dirname, "checkout-personalization-http.spec.ts"),
      "utf8",
    ) as string;

    expect(source).toContain("rateLimiterModuleDouble(");
    // The hand-list is the defect: a factory literal naming constants one by one.
    expect(source).not.toMatch(/CASE_BUYER_READ_LIMIT:\s*\{/);
  });
});

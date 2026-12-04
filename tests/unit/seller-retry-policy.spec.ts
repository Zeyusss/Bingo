import { readFileSync } from "fs";
import { join } from "path";
// The request manager retried anything it was given, method-blind, and read
// `options.retries || MAX_RETRIES`, so retries: 0 quietly became three. A POST
// that timed out after the server had already acted was sent again: a second
// order, a second refund.
import { resolveRetries, IDEMPOTENT_METHODS } from "../../apps/seller-ui/src/utils/requestManager";

describe("request manager retry policy", () => {
  it("retries a method that is safe to repeat", () => {
    expect(resolveRetries({ method: "GET" })).toBe(3);
    expect(resolveRetries({ method: "get" })).toBe(3);
    expect(resolveRetries(undefined)).toBe(3); // no method means GET
    for (const method of IDEMPOTENT_METHODS) expect(resolveRetries({ method })).toBe(3);
    // PUT is idempotent by HTTP definition, so it keeps the default.
    expect(resolveRetries({ method: "PUT" })).toBe(3);
  });

  it("does not retry a method that is not, unless the caller asks", () => {
    for (const method of ["POST", "PATCH", "DELETE"]) {
      expect(resolveRetries({ method })).toBe(0);
    }
    expect(resolveRetries({ method: "POST" }, { retries: 2 })).toBe(2);
  });

  it("honours an explicit retries: 0 instead of falling back to the default", () => {
    expect(resolveRetries({ method: "GET" }, { retries: 0 })).toBe(0);
    expect(resolveRetries({ method: "POST" }, { retries: 0 })).toBe(0);
  });

  it("never returns a negative or fractional count", () => {
    expect(resolveRetries({ method: "GET" }, { retries: -1 })).toBe(0);
  });

  it("takes the manager's own maximum as the default for idempotent calls", () => {
    expect(resolveRetries({ method: "GET" }, {}, 5)).toBe(5);
  });
});

describe("request manager wiring", () => {
  const source = readFileSync(
    join(__dirname, "../../apps/seller-ui/src/utils/requestManager.ts"),
    "utf8"
  );

  it("resolves the count after the options spread, so an explicit 0 survives", () => {
    expect(source).toContain("...options,");
    expect(source).toMatch(/\.\.\.options,\s*\/\/ After the spread[\s\S]*retries: resolveRetries\(config, options, this\.MAX_RETRIES\),/);
  });

  it("decides through the budget helper, not by comparing options.retries directly", () => {
    // A wiring tripwire, not a pin on the wording: the decision has to go
    // through retryBudgetFor, or an answered POST and a POST that never left
    // get the same treatment again.
    expect(source).toContain("retryBudgetFor(");
    expect(source).not.toContain("options.retries || this.MAX_RETRIES");
  });
});

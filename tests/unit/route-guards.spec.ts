// The route table is the only thing standing between a client and an operator's
// data: the gateway forwards /admin and /order unauthenticated, so a handler
// registered without its guard looks exactly like one registered with it until
// someone reads that line.
//
// The rules and the allowlist live in scripts/check-route-guards.js, which runs
// from the CLI as well; this spec is what makes CI enforce them.
import {
  checkRouteGuards,
  checkNotFoundHandlers,
  ALLOWED,
  EXCUSED,
} from "../../scripts/check-route-guards";

const explain = (violations: { route?: any; file?: string; message: string }[]) =>
  violations.map((v) => `${v.route?.file ?? v.file}:${v.route?.line ?? ""} ${v.message}`).join("\n");

describe("route guards", () => {
  it("gives every handler the guard its path and method imply", () => {
    const { routes, violations } = checkRouteGuards();
    // A parse that silently read nothing would pass every rule; the table is
    // ~267 handlers today and must never fall back to a handful.
    expect(routes.length).toBeGreaterThan(250);
    expect(explain(violations)).toBe("");
  });

  it("registers no method and path twice, so a looser guard cannot shadow a stricter one", () => {
    const { routes } = checkRouteGuards();
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    for (const route of routes) {
      // The same path with different parameter names is the same path.
      const key = `${route.method} ${route.path.replace(/:[^/]+/g, ":p")}`;
      const where = `${route.file}:${route.line}`;
      if (seen.has(key)) duplicates.push(`${key} at ${where} and ${seen.get(key)}`);
      else seen.set(key, where);
    }
    expect(duplicates).toEqual([]);
  });

  it("has an allowlist entry for every route that is deliberately public, and no dead ones", () => {
    const { violations } = checkRouteGuards();
    const dead = violations.filter((v) => v.rule === "dead-allowance");
    expect(explain(dead)).toBe("");
    // Each entry carries the reason it is safe, and an excused route carries the
    // fix it is waiting for; neither list may grow an entry without one.
    for (const entry of [...ALLOWED, ...EXCUSED]) {
      const reason = (entry as { reason?: string }).reason;
      expect(typeof reason).toBe("string");
      expect(reason!.trim().length).toBeGreaterThan(0);
    }
  });

  it("answers an unknown path with JSON in every service", () => {
    expect(explain(checkNotFoundHandlers())).toBe("");
  });
});

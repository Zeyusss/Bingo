// The route table is the only thing standing between a client and an operator's
// data: the gateway forwards /admin and /order unauthenticated, so a handler
// registered without its guard looks exactly like one registered with it until
// someone reads that line.
//
// The rules live in scripts/check-route-guards.js, which runs from the CLI as
// well; this spec is what makes CI enforce them. The fixture roots under
// fixtures/route-guards are the proof that each rule bites: every one of them is
// a tree the checker must refuse, so a rule that stops firing fails here instead
// of quietly reporting "ok" on the real tree.
import path from "path";
import {
  checkRouteGuards,
  checkNotFoundHandlers,
  ALLOWED,
  MOUNT,
} from "../../scripts/check-route-guards";

const FIXTURES = path.join(__dirname, "fixtures/route-guards");
const fixture = (name: string) => path.join(FIXTURES, name);

const explain = (violations: { route?: any; file?: string; message: string }[]) =>
  violations.map((v) => `${v.route?.file ?? v.file}:${v.route?.line ?? ""} ${v.message}`).join("\n");

const fixtureViolations = (name: string) => checkRouteGuards(fixture(name)).violations;
const fixtureRules = (name: string) => fixtureViolations(name).map((v) => v.rule);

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
    // Each entry carries the reason it is safe. An entry whose reason names a
    // guard says so in `guard`, so the entry stops covering the route the moment
    // that guard is gone.
    for (const entry of ALLOWED) {
      const reason = (entry as { reason?: string }).reason;
      expect(typeof reason).toBe("string");
      expect(reason!.trim().length).toBeGreaterThan(0);
    }
  });

  it("answers an unknown path with JSON in every service", () => {
    expect(explain(checkNotFoundHandlers())).toBe("");
  });
});

describe("every route file is read", () => {
  it("fails on a route file nobody mounted", () => {
    expect(fixtureRules("unmounted-file")).toContain("unmounted-route-file");
  });

  it("fails on a route registered on the app with no APP_LEVEL entry", () => {
    expect(fixtureRules("app-route")).toContain("unregistered-app-route");
  });

  it("fails on router.route() chains and non-literal paths instead of skipping them", () => {
    expect(fixtureRules("route-chain")).toContain("unsupported-construct");
    expect(fixtureRules("non-literal-path")).toContain("unsupported-construct");
  });

  it("reads a route file in a subdirectory of src/routes", () => {
    // One level of readdir left apps/<app>/src/routes/v2/x.routes.ts invisible:
    // not MOUNT-checked, not counted, no violation at all.
    expect(fixtureRules("deep-route-file")).toContain("unmounted-route-file");
  });

  it('fails on router["get"](...) instead of skipping it', () => {
    expect(fixtureRules("bracket-access")).toContain("unsupported-construct");
  });

  it("fails on a nested router that is not imported from its own route file", () => {
    // Skipping every use(path, XRouter) hid a router defined in this same file
    // twice: once at the mount, once at the scan, which only follows router.
    expect(fixtureRules("inline-router")).toContain("unsupported-construct");
    expect(explain(fixtureViolations("inline-router"))).toContain("api");
  });

  it("fails on a router built in a service main and mounted on the app", () => {
    // Not a route file, but order-service's main is read and /order is
    // forwarded unauthenticated, so a router built there hides routes too.
    expect(fixtureRules("main-router")).toContain("unsupported-construct");
  });

  it("fails on a router built in this file and mounted with no path", () => {
    // router.use(zzInner) read as a base guard, and zzInner's routes were
    // invisible.
    expect(fixtureRules("no-path-mount")).toContain("unsupported-construct");
  });

  it("fails on a mount whose second argument is not a bare identifier", () => {
    // router.use("/x", require("./y").default) fell through the silent continue.
    expect(fixtureRules("require-mount")).toContain("unsupported-construct");
  });

  it("fails on a file in MOUNT that yields no route", () => {
    // Renaming the router variable in cart.routes.ts took the count from 267 to
    // 262 and the check still said ok.
    expect(fixtureRules("mounted-no-routes")).toContain("mounted-file-no-routes");
  });
});

describe("every route carries its guard", () => {
  it("fails on a write with no identity guard", () => {
    expect(fixtureRules("unguarded-write")).toContain("unguarded-route");
  });

  it("fails on a read with no identity guard and no allowlist entry", () => {
    // A read leaks as surely as a write; the storefront reads are public because
    // each one says so, not because it is a GET.
    expect(fixtureRules("unguarded-read")).toContain("unguarded-route");
  });

  it("fails on a route on a role mount without the role", () => {
    expect(fixtureRules("mount-guard")).toContain("mount-guard");
  });

  it("fails when an allowlist entry's own guard is missing from the route", () => {
    expect(fixtureRules("allowance-guard")).toContain("missing-allowance-guard");
  });

  it("applies a router.use base guard only to the routes registered after it", () => {
    const violations = fixtureViolations("base-guard-order");
    const flagged = violations.map((v) => `${v.route.path}`);

    // Registered above the base guard, so Express runs it with no role check.
    expect(flagged).toContain("/admin/api/early");
    expect(flagged).not.toContain("/admin/api/late");
  });
});

describe("the 404 handler runs last", () => {
  it("fails when a service mounts it before its routers", () => {
    const violations = checkNotFoundHandlers(fixture("not-found-order"));

    expect(explain(violations)).toContain("admin-service mounts notFoundHandler before its routers");
    // The seven services that mount it in the right place are not flagged.
    expect(violations.map((v) => v.file)).toEqual(["apps/admin-service/src/main.ts"]);
  });
});

describe("the mount table", () => {
  it("names a file for every route file on disk", () => {
    // The fixture above is what proves the check fires; this is the real table.
    const { violations } = checkRouteGuards();
    expect(violations.filter((v) => v.rule === "unmounted-route-file")).toEqual([]);
    expect(Object.keys(MOUNT).length).toBeGreaterThanOrEqual(13);
  });
});

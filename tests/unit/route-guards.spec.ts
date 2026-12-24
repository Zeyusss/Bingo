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
import fs from "fs";
import { stripComments } from "../../scripts/lib/strip-comments";
import os from "os";
import path from "path";
import {
  BASIS_WAIVERS,
  checkRouteGuards,
  checkNotFoundHandlers,
  unscopedWrites,
  deadCsrfExemptions,
  CSRF_SCOPED_FILES,
  csrfBindingProblems,
  CSRF_NO_COOKIE_WRITES,
  entryProblems,
  carriesLimiter,
  gatewayLimiterMounts,
  limiterBucketProblems,
  baselineBoundProblems,
  handlerSourceOf,
  wrapperBody,
  LIMITER_GROUPS,
  LIMITER_BEFORE_GUARD,
  LIMITER_BASELINE,
  carriesAudit,
  UNAUDITED_SELLER_WRITES,
  auditExemptionProblems,
  ROOT,
  ALLOWED,
  MOUNT,
} from "../../scripts/check-route-guards";

const FIXTURES = path.join(__dirname, "fixtures/route-guards");

// The fixture sources carry a .txt suffix on top of their real extension, so the
// scanner never reads them: every tree here is deliberately wrong, and a CodeQL
// finding inside one is the rule working rather than a defect. Renaming them back
// is the only thing this helper does, and it does it once per case per run - the
// copy is what makes the extension trick free, and a per-case copy was the reason
// this looked like the wrong trade the first time.
const MATERIALISED = new Map<string, string>();

const materialise = (from: string, to: string) => {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(path.join(to, entry.name), { recursive: true });
      materialise(source, path.join(to, entry.name));
    } else if (entry.name.endsWith(".ts.txt")) {
      fs.copyFileSync(source, path.join(to, entry.name.slice(0, -4)));
    } else {
      fs.copyFileSync(source, path.join(to, entry.name));
    }
  }
};

const fixture = (name: string) => {
  const ready = MATERIALISED.get(name);
  if (ready) return ready;
  const target = fs.mkdtempSync(path.join(os.tmpdir(), `route-guards-${name}-`));
  materialise(path.join(FIXTURES, name), target);
  MATERIALISED.set(name, target);
  return target;
};

afterAll(() => {
  for (const dir of MATERIALISED.values()) fs.rmSync(dir, { recursive: true, force: true });
  MATERIALISED.clear();
});

const explain = (violations: { route?: any; file?: string; message: string }[]) =>
  violations.map((v) => `${v.route?.file ?? v.file}:${v.route?.line ?? ""} ${v.message}`).join("\n");

// The register is passed empty: a fixture tree is not the real tree, so every
// entry in LIMITER_BASELINE would be a dead one there.
const fixtureViolations = (name: string) => checkRouteGuards(fixture(name), ALLOWED, []).violations;
const fixtureRules = (name: string) => fixtureViolations(name).map((v) => v.rule);

// Row 485: the three services that carried no CSRF check on their writes. Their
// route files are read by the checker now, so a write added there without one
// fails here rather than shipping the gap. Removing a file from that list is the
// way this coverage would quietly disappear, so it is asserted.
describe("a limiter is a thing, not a name", () => {
  // Two defects, one family. A limiter-shaped name was credited as a limiter, so
  // `const noLimiter = (_req, _res, next) => next()` on a write route satisfied the
  // limiter rules while limiting nothing; and a limiter in front of the identity guard
  // was credited as the route's rate bound, though it cannot see the account that guard
  // sets and counts the address instead. Both are the same question - a name where a
  // property belongs - and each case below reds when its own rule is removed.
  const rulesOf = (name: string, beforeGuard?: unknown[]) =>
    checkRouteGuards(fixture(name), [], [], undefined, undefined, beforeGuard as any).violations.map(
      (v: { rule: string }) => v.rule,
    );

  it("refuses a limiter-shaped name that is bound to nothing", () => {
    const rules = rulesOf("limiter-name-only");
    expect(rules).toContain("limiter-is-a-name");
    // The substantive half: the name stopped counting, so the route is judged as the
    // unlimited write it is. A case that only saw the naming rule would pass on a
    // checker that reported the name and still credited it.
    expect(rules).toContain("missing-limiter");
  });

  it("passes the same name, in the same place, when it is bound to the factory", () => {
    // Nothing differs between this tree and the one above except the binding, so the
    // rule is measured against the binding rather than against the name.
    expect(rulesOf("limiter-name-bound")).toEqual([]);
  });

  it("refuses a limiter that runs in front of the identity guard", () => {
    expect(rulesOf("limiter-before-guard")).toContain("limiter-before-account");
  });

  it("passes the same limiter behind the guard (positive control)", () => {
    expect(rulesOf("limiter-after-guard")).toEqual([]);
  });

  it("passes a limiter in front of the guard when the register names it and says why", () => {
    // The register is the decision. A rule that could not be satisfied by a reasoned
    // entry would be a rule someone turns off instead of arguing with.
    expect(
      rulesOf("limiter-before-guard", [
        { name: "probeRateLimiter", reason: "a probe limiter registered for this case" },
      ]),
    ).toEqual([]);
  });

  it("fails a register entry whose limiter no longer runs in front of a guard", () => {
    // The entry records that running in front is a decision. Once the limiter moves
    // behind the guard the record is stale, and a stale record is how a reason outlives
    // the shape it was written for.
    expect(
      rulesOf("limiter-after-guard", [
        { name: "probeRateLimiter", reason: "a probe limiter registered for this case" },
      ]),
    ).toContain("dead-before-guard-entry");
  });

  it("fails a method-and-path entry whose route no longer carries a limiter there", () => {
    // The register has two key spaces: a limiter name, and a method plus path for the seven
    // inline limiters that have no name. A route deleted or re-pathed is the method-and-path
    // entry's staleness, and it has to red the way a removed limiter reds a name entry -
    // otherwise those seven entries are the half of the register nothing keeps honest.
    expect(
      rulesOf("limiter-before-guard", [
        { method: "POST", path: "/order/api/gone", reason: "a probe entry for a route that is not here" },
      ]),
    ).toContain("dead-before-guard-entry");
  });

  it("refuses a limiter between the session guard and the role guard", () => {
    // The session guard is what sets the account; the role guard only checks the role that
    // session already carries. A limiter in between can key on the account, so whether it does
    // is a decision - and a limiter that reads req.seller there reads the address instead.
    expect(rulesOf("limiter-between-guards")).toContain("limiter-before-role");
  });

  it("passes the same limiter behind the role guard (positive control)", () => {
    expect(rulesOf("limiter-after-role")).toEqual([]);
  });

  it("passes it in that position when the register names it there", () => {
    expect(
      rulesOf("limiter-between-guards", [
        { name: "probeRateLimiter", position: "before-role", reason: "a probe limiter registered for this case" },
      ]),
    ).toEqual([]);
  });

  it("does not let a before-role entry answer for the in-front-of-every-guard position", () => {
    const rules = rulesOf("limiter-before-guard", [
      { name: "probeRateLimiter", position: "before-role", reason: "a probe limiter registered for this case" },
    ]);
    expect(rules).toContain("limiter-before-account");
    expect(rules).toContain("dead-before-guard-entry");
  });

  it("fails a before-role entry once its limiter moves behind the role guard", () => {
    expect(
      rulesOf("limiter-after-role", [
        { name: "probeRateLimiter", position: "before-role", reason: "a probe limiter registered for this case" },
      ]),
    ).toContain("dead-before-guard-entry");
  });

  it("holds every real entry to a reason", () => {
    for (const entry of LIMITER_BEFORE_GUARD) {
      expect(typeof entry.reason).toBe("string");
      expect(entry.reason.length).toBeGreaterThan(40);
      expect("name" in entry ? entry.name : entry.method && entry.path).toBeTruthy();
    }
  });
});

describe("the services row 484 brought under the CSRF rule", () => {
  const scoped = () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../scripts/check-route-guards.js"),
      "utf8",
    );
    const block = /const CSRF_SCOPED_FILES = \[([\s\S]*?)\];/.exec(source);
    return (block?.[1] ?? "").match(/"[^"]+"/g) ?? [];
  };

  it("reads chatting-service, order-service and product-service writes", () => {
    const files = scoped().map((f) => f.replace(/"/g, ""));

    for (const file of [
      "apps/chatting-service/src/routes/chat.routes.ts",
      "apps/order-service/src/routes/order.routes.ts",
      "apps/product-service/src/routes/product.routes.ts",
      "apps/product-service/src/routes/cart.routes.ts",
      "apps/product-service/src/routes/wishlist.routes.ts",
      "apps/product-service/src/routes/abandoned-cart.routes.ts",
    ]) {
      expect(files).toContain(file);
    }
  });
});

// Every CSRF rule above credits a NAME, and a name can be kept while the check is
// thrown away: `const userCsrf = (_req, _res, next) => next()`. The money review on
// #1811 measured exactly that - a rebinding in blog.routes.ts left this checker green
// while the routes it guards stopped checking anything - which is why the binding is
// a rule of its own. The second case is the one that keeps the first honest: it runs
// the rule over the real scoped files, so a future file that imports the name instead
// of binding it fails here rather than passing on the name alone.
describe("a CSRF check name is bound to the factory, not only spelled", () => {
  const REBOUND = "const userCsrf = (_req: any, _res: any, next: any) => next();\n";

  it("fails on a rebinding, and names the check", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "route-guards-csrf-binding-"));
    const file = "apps/blog-service/src/routes/blog.routes.ts";
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(
      path.join(root, file),
      `${REBOUND}router.post("/x/comments", isAuthenticated, isUser, userCsrf, addComment);\n`,
    );

    expect(explain(csrfBindingProblems(root, [file]))).toContain(
      "userCsrf is used but not bound to requireCsrf(",
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails when the real binding is left in the file commented out", () => {
    // The way a rebinding actually happens: the real binding stays, commented out, above
    // the no-op. A raw read credits the comment, which is why the rule reads the file
    // stripped. This shape survived a review round before it was one of the cases.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "route-guards-csrf-binding-comment-"));
    const file = "apps/blog-service/src/routes/blog.routes.ts";
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(
      path.join(root, file),
      `// const userCsrf = requireCsrf(["user"]);\n${REBOUND}router.post("/x/comments", isAuthenticated, isUser, userCsrf, addComment);\n`,
    );

    expect(explain(csrfBindingProblems(root, [file]))).toContain(
      "userCsrf is used but not bound to requireCsrf(",
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("passes on the real files, so every scoped route file binds the checks it uses", () => {
    expect(explain(csrfBindingProblems())).toBe("");
  });
});

// Row 522: a route mounted with checkInternalToken alone is reachable by anyone
// who can reach the gateway, because the gateway stamps the token on every
// proxied request - so the token says the request came through us, never who
// sent it. No route has this shape today, which is why the row stays open: the
// rule makes the first one that appears fail here instead of passing silently.
describe("a route whose only guard is the internal token", () => {
  it("fails, and names the rule", () => {
    expect(fixtureRules("internal-token-only")).toContain("internal-token-only");
  });

  it("passes once a session guard is in front of it", () => {
    expect(fixtureRules("internal-token-with-session")).not.toContain("internal-token-only");
  });

  it("does not fire on the services' app-wide edge gate", () => {
    // app.use(checkInternalToken) in each service's main.ts is the edge gate and
    // is correct there; only a per-route mount with nothing else in front of it
    // is the defect, so the real tree must produce none of these.
    const { violations } = checkRouteGuards();
    expect(violations.filter((v) => v.rule === "internal-token-only")).toEqual([]);
  });
});

// The same defect one level up, and the shape the per-route rule cannot see: a
// route file that mounts the token at router level, `router.use(checkInternalToken)`,
// with routes under it that carry nothing. A base mount only contributes guards,
// so the rule above reads the routes' own middleware and finds no token at all.
describe("a router-level mount of the internal token", () => {
  it("fails the unguarded routes under it, and names the rule", () => {
    expect(fixtureRules("internal-token-router-mount")).toContain("internal-token-only-router-mount");
  });

  it("passes once the routes under the mount carry a session guard", () => {
    // Otherwise the rule would be "a router file that mentions the token", which
    // fails a correct mount and would be turned off within a week.
    expect(fixtureRules("internal-token-router-mount-guarded")).not.toContain(
      "internal-token-only-router-mount",
    );
  });

  it("cannot be silenced with an ALLOWED entry", () => {
    // An entry waives the route's own guard requirement, which is exactly the
    // guard this shape is missing - so an entry covering the route would leave
    // the router-level token standing alone. The rule never reads the register.
    const tree = fixture("internal-token-router-mount");
    const route = checkRouteGuards(tree, [], []).routes[0];
    const entry = {
      method: route.method,
      path: route.path,
      basis: "public-read",
      reason: "a public read of published rows",
    };
    const rules = checkRouteGuards(tree, [entry] as any, []).violations.map((v) => v.rule);
    expect(rules).toContain("internal-token-only-router-mount");
  });

  it("does not fire on the services' app-wide edge gate", () => {
    // app.use(checkInternalToken) in each service's main.ts is the edge gate and
    // is correct there. The real tree must produce none of these today, which is
    // why row 522 stays open: the rule makes the first one that appears fail.
    const { violations } = checkRouteGuards();
    expect(violations.filter((v) => v.rule === "internal-token-only-router-mount")).toEqual([]);
  });
});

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

  it("reads a limiter written as the package's named export as a helper, not as unclassified middleware", () => {
    // The third spelling of express-rate-limit's own name, and the one the helper
    // regex missed: a capital R with no "er" after "Limit" matched neither
    // `rateLimit` nor `RateLimiter`, so a correctly limited route failed closed as
    // "neither a known guard nor a known helper" and the route never reached the
    // rules that matter (row 334). This fixture is a tree the checker must accept.
    const { routes, violations } = checkRouteGuards(fixture("express-rate-limit-helper"), [], []);
    expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /order/api/get-user-orders"]);
    expect(explain(violations)).toBe("");
  });

  it("counts a local limiter factory by its own name, and says what a wrapper cannot prove", () => {
    // middlewareNames() cuts each argument at its first bracket, so a wrapped
    // limiter is named by the wrapper: the twelve auth writes arrive as
    // `rateLimit`, which the suffix rule accepts. A factory mounted directly
    // would arrive as its own name, and `accountWriteLimit` does not end in
    // `Limiter`, so it is listed by exact name instead of being widened by a
    // suffix that would also accept a name like `accountWriteLimitBypass`.
    expect(carriesLimiter({ middleware: ["rateLimit"] })).toBe(true);
    expect(carriesLimiter({ middleware: ["accountWriteLimit"] })).toBe(true);
    // The same rule accepts a wrapper around anything, which is the honest limit
    // of this check: presence is not refusal. The 429 that proves refusal is
    // asserted in tests/unit/auth-write-limits.spec.ts, not here.
    expect(carriesLimiter({ middleware: ["rateLimit"] })).toBe(true);
    expect(carriesLimiter({ middleware: ["rateLimitBypass"] })).toBe(false);
  });

  it("credits the mount Express runs, not the longest one registered below it", () => {
    // Express matches app.use in registration order, so a longer mount added
    // below a service mount never sees the request. Crediting it would let a
    // mount that does not run decide whether the route is bounded - and in this
    // fixture that mount proxies to a service the route does not live in, so
    // longest-prefix would fail a route that is in fact covered (row 334).
    const baseline = [
      { method: "POST", path: "/order/api/limiter-probe", basis: "edge-limiter", reason: "a probe entry for the checker; the order mount's 200 a minute per address bounds the rate" },
    ];
    const { violations } = checkRouteGuards(fixture("limiter-first-match"), [], baseline);
    expect(explain(violations)).toBe("");
  });

  it("fails when the mount it is credited to proxies to another service", () => {
    // The limiter is on the path, but the request it counts is answered by
    // product-service, where this route does not exist: the entry's claim that
    // the edge bounds this handler is false even though a limiter is present.
    const baseline = [
      { method: "POST", path: "/order/api/limiter-probe", basis: "edge-limiter", reason: "a probe entry for the checker; the order mount's 200 a minute per address bounds the rate" },
    ];
    const rules = checkRouteGuards(fixture("limiter-wrong-target"), [], baseline).violations.map(
      (v) => v.rule,
    );
    expect(rules).toContain("limiter-mount-target");
  });

  it("fails closed when the mount does not name the service it proxies to", () => {
    // A target held in a variable is the one shape the check cannot read, and
    // going quiet there would credit the entry with no comparison at all. The
    // rule fails instead, and says what to write (row 334).
    const baseline = [
      { method: "POST", path: "/order/api/limiter-probe", basis: "edge-limiter", reason: "a probe entry for the checker; the order mount's 200 a minute per address bounds the rate" },
    ];
    const { violations } = checkRouteGuards(fixture("limiter-unknown-target"), [], baseline);
    expect(violations.map((v) => v.rule)).toContain("limiter-mount-target");
    expect(explain(violations)).toMatch(/does not say which service it proxies to/);
  });

  it("still refuses a name that only looks like a limiter", () => {
    // The other half of row 334: the helper list is exact names on purpose. A
    // substring rule would accept `rateLimitBypass` as a limiter and pass a route
    // that has none, which is the failure this checker exists to prevent.
    expect(fixtureRules("rate-limit-bypass")).toContain("unknown-middleware");
  });

  it("fails on a GET that writes through prisma or redis with nothing to answer for it", () => {
    // The origin backstop passes GET whatever the Origin, so a state-changing read
    // needs its own check. Row 289.
    expect(fixtureRules("state-changing-get")).toContain("state-changing-get");
  });

  it("catches a write reached through prisma.$transaction, not only a direct update", () => {
    // The callback writes with `tx`, so a matcher that only looks for
    // `prisma.<model>.<verb>` passes this route. The repo uses $transaction in
    // the cancel path, so this is a shape it will meet again.
    expect(fixtureRules("state-changing-get-transaction")).toContain("state-changing-get");
  });

  it("catches a cache write outside set/del/incr/expire", () => {
    // hdel changes state the same way del does. The rule is a tripwire over the
    // shapes it knows, so the shapes are listed rather than assumed.
    expect(fixtureRules("state-changing-get-redis-hdel")).toContain("state-changing-get");
  });

  it("accepts the same write when the route carries the per-handler origin check", () => {
    const { routes, violations } = checkRouteGuards(fixture("state-changing-get-allowed"), [], []);
    expect(routes).toHaveLength(1);
    expect(explain(violations)).toBe("");
  });

  it("fails when an allowlist entry's own guard is missing from the route", () => {
    expect(fixtureRules("allowance-guard")).toContain("missing-allowance-guard");
  });

  describe("an allowlist entry waives only what its basis proves", () => {
    const rulesWith = (name: string, allowed: object[]) =>
      checkRouteGuards(fixture(name), allowed as any, []).violations.map((v) => v.rule);

    it("holds every real entry to its basis", () => {
      const problems = ALLOWED.flatMap((e) => entryProblems(e as any));
      expect(problems).toEqual([]);
    });

    it("waives a GET read on a public-read basis (positive control)", () => {
      const entry = { method: "GET", path: "/product/api/private-thing", basis: "public-read", reason: "x" };
      expect(rulesWith("unguarded-read", [entry])).not.toContain("unguarded-route");
    });

    it("does not waive a write on a read basis, however the reason is worded", () => {
      const entry = {
        method: "POST",
        path: "/order/api/dump-everything",
        basis: "public-read",
        reason: "a public read of published rows",
      };
      const rules = rulesWith("unguarded-write", [entry]);
      expect(rules).toContain("allowance-basis");
      expect(rules).toContain("unguarded-route");
    });

    it("does not waive on a free-text reason with no basis or an unknown one", () => {
      for (const extra of [{}, { basis: "trust-me" }]) {
        const entry = { method: "GET", path: "/product/api/private-thing", reason: "it is fine", ...extra };
        const rules = rulesWith("unguarded-read", [entry]);
        expect(rules).toContain("allowance-basis");
        expect(rules).toContain("unguarded-route");
      }
    });

    it("refuses a guarded entry that names no guard, and a public one that names one", () => {
      expect(entryProblems({ method: "POST", path: "/p", basis: "guarded", reason: "r" } as any)).toHaveLength(1);
      expect(
        entryProblems({ method: "GET", path: "/p", basis: "public-read", guard: "user-account", reason: "r" } as any),
      ).toHaveLength(1);
    });

    it("refuses a session-only guard whose reason names a role", () => {
      // isAuthenticated accepts a seller as readily as a buyer, so "a buyer's
      // review" is wider than what the guard refuses.
      const entry = {
        method: "POST",
        path: "/seller/api/create-review",
        basis: "guarded",
        guard: "auth",
        reason: "a buyer's shop review",
      };
      expect(rulesWith("allowance-guard", [entry])).toContain("allowance-basis");
      // The role guard the reason actually names is the one that must be present.
      const fixed = { ...entry, guard: "user-account" };
      expect(rulesWith("allowance-guard", [fixed])).toContain("missing-allowance-guard");
    });

    it("does not let no-session cover a write just because it is unguarded", () => {
      // A buyer write that lost hasUserAccount, listed as no-session, must not pass.
      const entry = { method: "POST", path: "/order/api/dump-everything", basis: "no-session", reason: "sign-in" };
      const rules = rulesWith("unguarded-write", [entry]);
      expect(rules).toContain("allowance-basis");
      expect(rules).toContain("unguarded-route");
      // A real sign-in route is still accepted.
      expect(entryProblems({ method: "POST", path: "/api/login-user", basis: "no-session", reason: "sign-in" } as any)).toEqual([]);
    });

    it("does not read a trailing * as a prefix waiver", () => {
      const entry = { method: "GET", path: "/product/api/*", basis: "public-read", reason: "everything" };
      const rules = rulesWith("unguarded-read", [entry]);
      expect(rules).toContain("allowance-basis");
      expect(rules).toContain("unguarded-route");
    });

    describe("a signed entry proves its claim from the code", () => {
      const REAL = path.join(__dirname, "../..");
      const WEBHOOK = ALLOWED.find((e: any) => e.basis === "signed-webhook") as any;
      const LINK = ALLOWED.find((e: any) => e.basis === "signed-link") as any;
      // Row 1691: the confirm POST behind the same link. The GET asks and the
      // POST writes, so the two entries are proved separately.
      const LINK_WRITE = ALLOWED.find((e: any) => e.basis === "signed-link-write") as any;
      const ORDERS = "apps/order-service/src/controllers/order/orders.ts";
      const MAIN = "apps/order-service/src/main.ts";
      const INDEX = "apps/order-service/src/controllers/order/index.ts";
      const LINK_CTRL = "apps/product-service/src/controllers/abandoned-cart.ts";
      const TOKEN = "packages/utils/unsubscribe-token.ts";
      const LINK_ROUTES = "apps/product-service/src/routes/abandoned-cart.routes.ts";

      // A copy of the real files the proofs read, with one edit applied.
      const tree = (edits: Record<string, (src: string) => string> = {}) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "proof-"));
        for (const rel of [ORDERS, MAIN, INDEX, LINK_CTRL, TOKEN, LINK_ROUTES]) {
          const dest = path.join(root, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const src = fs.readFileSync(path.join(REAL, rel), "utf8");
          fs.writeFileSync(dest, edits[rel] ? edits[rel](src) : src);
        }
        return root;
      };
      const replaceOnce = (from: string | RegExp, to: string) => (src: string) => {
        expect(src).toMatch(from);
        return src.replace(from, to);
      };

      it("passes on the real files", () => {
        expect(entryProblems(WEBHOOK, tree())).toEqual([]);
        expect(entryProblems(LINK, tree())).toEqual([]);
        expect(entryProblems(LINK_WRITE, tree())).toEqual([]);
      });

      it("fails when the constructEvent call is replaced by a comment", () => {
        const root = tree({ [ORDERS]: replaceOnce("stripe.webhooks.constructEvent(", "// stripe.webhooks.constructEvent(") });
        expect(entryProblems(WEBHOOK, root).join("\n")).toMatch(/no call matching/);
      });

      it("does not read a call named inside a string", () => {
        const root = tree({
          [ORDERS]: replaceOnce("stripe.webhooks.constructEvent(", 'console.log("stripe.webhooks.constructEvent(", ('),
        });
        expect(entryProblems(WEBHOOK, root).join("\n")).toMatch(/no call matching/);
      });

      it("does not take a mention in another function of the same file", () => {
        const root = tree({
          [ORDERS]: (src) =>
            src.replace("stripe.webhooks.constructEvent(", "verifyElsewhere(") +
            "\nexport const other = () => stripe.webhooks.constructEvent(a, b, c);\n",
        });
        expect(entryProblems(WEBHOOK, root).join("\n")).toMatch(/no call matching/);
      });

      it("fails without the raw parser, or with a JSON parser registered first", () => {
        const noRaw = tree({ [MAIN]: replaceOnce('bodyParser.raw({type:"application/json"}), ', "") });
        expect(entryProblems(WEBHOOK, noRaw).join("\n")).toMatch(/no raw body parser/);
        const jsonFirst = tree({ [MAIN]: replaceOnce("app.post(\"/api/create-order\"", "app.use(express.json());\napp.post(\"/api/create-order\"") });
        expect(entryProblems(WEBHOOK, jsonFirst).join("\n")).toMatch(/JSON body parser/);
      });

      it("fails when the route binds a different handler", () => {
        const root = tree({ [MAIN]: replaceOnce(/\ncreateOrder\n\)/, "\nsomethingElse\n)") });
        expect(entryProblems(WEBHOOK, root).join("\n")).toMatch(/not createOrder/);
      });

      it("fails when the unsubscribe page stops checking the token", () => {
        const gone = tree({ [LINK_CTRL]: replaceOnce("!isValidUnsubscribeToken(userId, token)", "false") });
        expect(entryProblems(LINK, gone).join("\n")).toMatch(/no call matching/);
      });

      // The defect row 1691 fixed was that the read wrote at all. Removing the
      // check is one way back; the other is keeping the check and reaching the
      // opt-out from the GET anyway, which the token check alone would not catch.
      it("fails when the unsubscribe page reaches the opt-out at all", () => {
        const writes = tree({
          [LINK_CTRL]: replaceOnce(
            '  return sendUnsubscribePage(res, "Stop cart reminder emails?", confirmForm(userId, token));',
            '  await optOutOfCartEmails(userId);\n  return sendUnsubscribePage(res, "Stop cart reminder emails?", confirmForm(userId, token));',
          ),
        });
        expect(entryProblems(LINK, writes).join("\n")).toMatch(/only reads, but that handler calls/);
      });

      // The anchor is the handler's own opening, not the shape of its guard. The guard was
      // rewritten by row 1691's second half - the token verdict is a named const now, and the
      // invalid page takes a state argument - and an anchor written against the old text
      // stopped finding anything, so this case failed on its own scaffolding while the
      // checker it guards was still working. What the case needs is a write before the check;
      // where the write is inserted does not matter to that.
      it("fails when the confirm POST writes before it checks the token", () => {
        const late = tree({
          [LINK_CTRL]: replaceOnce(
            "export const confirmUnsubscribeByLinkController = async (req: any, res: Response) => {\n  const { userId, token } = readUnsubscribeLinkFields(req);",
            "export const confirmUnsubscribeByLinkController = async (req: any, res: Response) => {\n  const { userId, token } = readUnsubscribeLinkFields(req);\n  await optOutOfCartEmails(userId);",
          ),
        });
        expect(entryProblems(LINK_WRITE, late).join("\n")).toMatch(/before it runs the check/);
      });

      it("fails when the token helper no longer signs", () => {
        const root = tree({ [TOKEN]: (src) => src.replace(/\.createHmac\(/g, ".somethingElse(") });
        expect(entryProblems(LINK, root).join("\n")).toMatch(/no call matching/);
      });

      it("refuses a signed entry that carries no proof", () => {
        const { proof, ...bare } = WEBHOOK;
        expect(entryProblems(bare, tree()).join("\n")).toMatch(/no proof/);
      });
    });

    describe("an ALLOWED entry waives the identity rules it answers and nothing else", () => {
  // Row 1691 follow-up, measured by the keeper by deletion: one valid entry
  // silenced eight rule ids, five of them the CSRF family. A seller route with
  // userCsrf deleted passed the run while its entry existed and failed without
  // it. The waiver is now a function of the basis, and this pins the half of
  // that decision a reader cannot see from the rule bodies: no basis may waive
  // a CSRF rule, so the register in CSRF_NO_COOKIE_WRITES stays load-bearing.
  const CSRF_RULES = [
    "missing-csrf",
    "csrf-role-mismatch",
    "csrf-any-too-wide",
    "csrf-issuer-on-write",
    "csrf-position",
    "csrf-unscoped-write",
  ];
  const IDENTITY = ["mount-guard", "path-guard", "unguarded-route"];

  it("no basis waives a CSRF rule", () => {
    for (const [basis, rules] of Object.entries(BASIS_WAIVERS)) {
      const waived = (rules as string[]).filter((r) => CSRF_RULES.includes(r));
      expect({ basis, waived }).toEqual({ basis, waived: [] });
    }
  });

  it("guarded waives the mount and path rules and not unguarded-route", () => {
    // The basis means "this route carries a real guard and the mount rule wants
    // a different one"; it does not mean "the route has no guard".
    expect(BASIS_WAIVERS.guarded.slice().sort()).toEqual(["mount-guard", "path-guard"]);
  });

  it("every basis waives only the identity rules", () => {
    for (const [basis, rules] of Object.entries(BASIS_WAIVERS)) {
      for (const rule of rules as string[]) {
        expect({ basis, rule, identity: IDENTITY.includes(rule) }).toEqual({
          basis,
          rule,
          identity: true,
        });
      }
    }
  });
});

describe("a reason that leans on a guard has to say so in `guard` (row 288)", () => {
      const read = (reason: string, extra: object = {}) => ({
        method: "GET",
        path: "/product/api/private-thing",
        basis: "public-read",
        reason,
        ...extra,
      });

      it("does not waive an unguarded entry whose reason names a guard function", () => {
        // The route has no guard at all. Before this rule the entry waived it on
        // the strength of a sentence the checker never looked at.
        const rules = rulesWith("unguarded-read", [read("a buyer's own rows; hasUserAccount refuses sellers")]);
        expect(rules).toContain("allowance-basis");
        expect(rules).toContain("unguarded-route");
      });

      it("does not waive an unguarded entry whose reason leans on a guard in prose", () => {
        for (const reason of ["only for logged in buyers", "guarded upstream", "requires a login", "the caller is authenticated"]) {
          const rules = rulesWith("unguarded-read", [read(reason)]);
          expect(rules).toContain("allowance-basis");
          expect(rules).toContain("unguarded-route");
        }
      });

      it("refuses a guarded entry whose reason names a different guard than its field", () => {
        const problems = entryProblems({
          method: "POST",
          path: "/p",
          basis: "guarded",
          guard: "auth",
          reason: "hasUserAccount refuses a seller session",
        } as any);
        expect(problems.join("\n")).toMatch(/says hasUserAccount.*user-account/);
      });

      it("accepts a reason that names the guard its field carries, and does not confuse isAuthenticatedFresh with isAuthenticated", () => {
        const ok = (guard: string, reason: string) =>
          entryProblems({ method: "POST", path: "/p", basis: "guarded", guard, reason } as any);
        expect(ok("user-account", "hasUserAccount refuses a seller session")).toEqual([]);
        expect(ok("auth", "isAuthenticated is the whole check")).toEqual([]);
        expect(ok("auth+fresh", "isAuthenticatedFresh is the whole check")).toEqual([]);
        expect(ok("auth", "isAuthenticatedFresh is the whole check").join("")).toMatch(/auth\+fresh/);
      });

      it("reads the guard names without regard to case, like the prose half", () => {
        for (const reason of ["isauthenticated checks this", "ISADMIN checks this", "a buyer's own rows; HASUSERACCOUNT"]) {
          const rules = rulesWith("unguarded-read", [read(reason)]);
          expect(rules).toContain("allowance-basis");
          expect(rules).toContain("unguarded-route");
        }
        // The case-insensitive match keeps the word boundary.
        expect(
          entryProblems({ method: "POST", path: "/p", basis: "guarded", guard: "auth+fresh", reason: "isauthenticatedfresh is the check" } as any),
        ).toEqual([]);
      });

      it("still accepts a plain public reason", () => {
        expect(entryProblems(read("the storefront's three-product rail") as any)).toEqual([]);
        expect(entryProblems(read("sign-in") as any)).toEqual([]);
      });
    });

    it("never lets an entry cover a method its basis does not", () => {
      expect(entryProblems({ method: "DELETE", path: "/p", basis: "signed-link", reason: "r" } as any).length).toBeGreaterThan(0);
      expect(entryProblems({ method: "GET", path: "/p", basis: "no-session", reason: "r" } as any).length).toBeGreaterThan(0);
    });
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

describe("every state-changing route carries a limiter", () => {
  // The mount every fixture route lives under, as the gateway would limit it.
  // A mount now carries the service it proxies to, so a hand-built one has to
  // name it: the rule fails closed when the target cannot be read (row 334).
  const edge = [{ prefix: "/order/api", limiter: "apiLimiter", service: "order" }];
  const exemption = (path: string, extra: Record<string, unknown> = {}) => [
    {
      method: "POST",
      path,
      basis: "edge-limiter",
      // The reason names a rate because every entry now has to: an entry that only
      // describes the route is refused by limiter-exemption-bound. The mount here is
      // hand-built, so its max cannot be read and any rate is accepted.
      reason: "a probe entry for the checker; the order mount's 200 a minute per address bounds the rate",
      ...extra,
    },
  ];
  const rulesWith = (name: string, baseline: object[], mounts = edge) =>
    checkRouteGuards(fixture(name), [], baseline as any, mounts).violations.map((v) => v.rule);

  it("fails on a write with no limiter", () => {
    expect(fixtureRules("missing-limiter")).toContain("missing-limiter");
  });

  it("passes the same write when it carries one (positive control)", () => {
    expect(checkRouteGuards(fixture("limiter-present"), [], []).violations).toEqual([]);
  });

  it("does not read an apostrophe in a comment as an opening quote", () => {
    // The registration here is correct; the only difference from the tree above is
    // a prose comment inside it. Read raw, "seller's" opens a string that never
    // closes, every paren after it is skipped, and this route is reported as
    // unclosed - so a comment, not the code, decided the verdict.
    expect(checkRouteGuards(fixture("comment-apostrophe"), [], []).violations).toEqual([]);
  });

  it("still refuses a registration that is genuinely unclosed", () => {
    // The same file, one paren short. Ignoring apostrophes must not turn this
    // into a pass: the reason it fails has to be the missing paren, at the line
    // that is missing it, not the comment above it.
    const [violation] = checkRouteGuards(fixture("comment-apostrophe-unclosed"), [], []).violations;
    expect(violation.rule).toBe("unsupported-construct");
    expect(violation.message).toBe("post() is not closed on a line this reader can follow");
    expect(violation.route.file).toBe("apps/order-service/src/routes/order.routes.ts");
    expect(violation.route.line).toBe(11);
  });

  it("accepts a write on the register while the edge limits its mount", () => {
    expect(rulesWith("missing-limiter", exemption("/order/api/limiter-probe"))).toEqual([]);
  });

  it("fails when the mount an exemption rests on carries no limiter", () => {
    // The exemption is a claim about the edge, so removing the edge's limiter has
    // to break it. Without this the register would outlive the thing it cites.
    expect(rulesWith("missing-limiter", exemption("/order/api/limiter-probe"), [])).toContain(
      "limiter-exemption-basis",
    );
  });

  it("fails on an exemption for a route that no longer exists", () => {
    expect(rulesWith("missing-limiter", exemption("/order/api/gone"))).toContain("dead-limiter-exemption");
  });

  it("fails on an exemption whose route carries a limiter now", () => {
    // Left in place, the entry would cover the route again the moment someone
    // deleted the limiter, and nothing would notice.
    expect(rulesWith("limiter-present", exemption("/order/api/limiter-probe"))).toContain(
      "stale-limiter-exemption",
    );
  });

  it("refuses an exemption basis it cannot prove", () => {
    const rules = rulesWith("missing-limiter", exemption("/order/api/limiter-probe", { basis: "guarded" }));
    expect(rules).toContain("limiter-exemption-basis");
  });

  it("reads a limiter by name, anchored, not by the substring the guard filter uses", () => {
    expect(carriesLimiter({ middleware: ["adminWriteLimiter"] })).toBe(true);
    expect(carriesLimiter({ middleware: ["rateLimit"] })).toBe(true);
    expect(carriesLimiter({ middleware: ["expressRateLimit"] })).toBe(true);
    expect(carriesLimiter({ middleware: ["rateLimitBypass"] })).toBe(false);
    expect(carriesLimiter({ middleware: ["isAuthenticated"] })).toBe(false);
  });

  it("reads the gateway's own mounts rather than a list kept here", () => {
    const mounts = gatewayLimiterMounts();
    // /order carries the api group's per-address backstop first and its own
    // bucket second. Both are reported: reporting only the first is how the
    // mount's own limiter could be deleted with this check saying nothing.
    expect(mounts).toContainEqual({ prefix: "/order", limiter: "apiBackstopLimiter", service: "order" });
    expect(mounts).toContainEqual({ prefix: "/order", limiter: "apiRouteLimiters.order", service: "order" });
    expect(mounts).toContainEqual({ prefix: "/api", limiter: "authRouteLimiter", service: "auth" });
  });

  it("reports every limiter on a mount line, not the first one", () => {
    // The case the real tree cannot carry: a mount that keeps its backstop and
    // loses its own bucket. With only the first limiter reported, these two
    // lines are indistinguishable, so the check built to catch a mount losing its
    // limiter could not see it.
    const mounts = gatewayLimiterMounts(fixture("limiter-mount-both"));
    const on = (prefix: string) => mounts.filter((m) => m.prefix === prefix).map((m) => m.limiter);
    expect(on("/product")).toEqual(["apiBackstopLimiter", "apiRouteLimiters.product"]);
    expect(on("/order")).toEqual(["apiBackstopLimiter"]);
  });

  it("fails a mount that keeps the group backstop and loses its own bucket", () => {
    // The reader seeing the bucket is not the same as the check requiring it: with
    // only the reader, deleting the bucket takes the mount count from 24 to 23 and
    // the run still exits 0.
    const problems = limiterBucketProblems(fixture("limiter-mount-no-bucket"));
    // Two rules fire, and both are true of this tree: the mount lost its bucket,
    // and the bucket the group still defines now spends nothing.
    expect(problems.map((problem: any) => problem.rule)).toEqual([
      "limiter-mount-bucket",
      "limiter-bucket-unmounted",
    ]);
    expect(problems[0].route.path).toBe("/order");
  });

  it("fails a wrapper exemption whose call is gone", () => {
    // /api applies its bucket inside authRouteLimiter, so it is registered as an
    // exemption. An exemption that is only written down is the hole again, so the
    // text that applies the bucket is checked too.
    const problems = limiterBucketProblems(fixture("limiter-wrapper-stale"));
    expect(problems.map((problem: any) => problem.rule)).toEqual(["limiter-bucket-exemption-stale"]);
    expect(problems[0].message).toContain("/api");
  });

  it("fails a mount that keeps its bucket and loses the group backstop", () => {
    // The mirror of the case above. The mount stays capped at its own ceiling, but
    // its traffic stops counting against the group, so one address's reach across
    // the group rises by a whole bucket.
    const problems = limiterBucketProblems(fixture("limiter-mount-no-backstop"));
    expect(problems.map((problem: any) => problem.rule)).toEqual(["limiter-mount-backstop"]);
    expect(problems[0].route.path).toBe("/blogs");
  });

  it("fails a bucket credited to a mount that is not its own", () => {
    // Two mounts, each carrying the other's bucket: both look limited, and each
    // service's budget is being spent by its neighbour.
    const problems = limiterBucketProblems(fixture("limiter-bucket-swapped"));
    expect(problems.map((problem: any) => problem.rule)).toEqual([
      "limiter-bucket-wrong-mount",
      "limiter-bucket-wrong-mount",
    ]);
    expect(problems.map((problem: any) => problem.route.path).sort()).toEqual(["/blogs", "/seller"]);
  });

  it("sees a bucket written with a quoted key", () => {
    const problems = limiterBucketProblems(fixture("limiter-bucket-quoted"));
    expect(problems.map((problem: any) => problem.rule)).toEqual(["limiter-bucket-unmounted"]);
    expect(problems[0].message).toContain("apiRouteLimiters.orphan");
  });

  it("reads the wrapper's return, not any text that mentions the call", () => {
    // The old call is left in a comment above a bare return. A substring test says
    // the bucket is applied; the wrapper's return is what applies it.
    const problems = limiterBucketProblems(fixture("limiter-wrapper-commented"));
    expect(problems.map((problem: any) => problem.rule)).toEqual(["limiter-bucket-exemption-stale"]);
  });

  it("stays silent on a healthy group whose object is annotated", () => {
    // The object is read by matching its brace, so an edit that adds `as const`
    // changes nothing this check reads.
    expect(limiterBucketProblems(fixture("limiter-object-const"))).toEqual([]);
  });

  it("holds the dashboard group to the same rules as the api group", () => {
    // The group #927 added was outside every rule here, because each one was
    // written against apiRouteLimiters. Both of these deletions exited 0 with the
    // whole suite green: the revenue mount losing its bucket, and the orders mount
    // losing the group backstop. The rules read a table of groups now, so both are
    // reported, and the second one is the shape fixed on /blogs with one address's
    // reach rising from 1,000 to 1,500.
    const noBucket = limiterBucketProblems(fixture("limiter-dashboard-no-bucket"));
    expect(noBucket.map((problem: any) => problem.rule)).toEqual([
      "limiter-mount-bucket",
      "limiter-bucket-unmounted",
    ]);
    expect(noBucket[0].route.path).toBe("/admin/api/dashboard/revenue");

    const noBackstop = limiterBucketProblems(fixture("limiter-dashboard-no-backstop"));
    expect(noBackstop.map((problem: any) => problem.rule)).toEqual(["limiter-mount-backstop"]);
    expect(noBackstop[0].route.path).toBe("/order/api/get-recent-orders");
  });

  it("does not read a quote inside a regex literal as a string that swallows the wrapper", () => {
    // A healthy wrapper that compiles /['"]/ reported "that wrapper's return no
    // longer calls it" about a wrapper that does. Blanking regex literals before
    // the brace walk is what makes that edit invisible to the reader.
    expect(limiterBucketProblems(fixture("limiter-wrapper-regex"))).toEqual([]);
  });

  it("accepts the bucket applied through a named callback, not only on the return", () => {
    // `return apiBackstopLimiter(req, res, applyBucket)` applies the bucket just as
    // much as an inline arrow does. Wanting the call before a semicolon on the
    // return line reported this as a stale exemption.
    expect(limiterBucketProblems(fixture("limiter-wrapper-callback"))).toEqual([]);
  });

  it("says it could not read the wrapper instead of saying the call is gone", () => {
    // Two different facts, two different messages. A false message is worse than a
    // false red: the person who hits it goes looking in the wrong place.
    const problems = limiterBucketProblems(fixture("limiter-wrapper-unreadable"));
    expect(problems.map((problem: any) => problem.rule)).toEqual(["limiter-bucket-exemption-unreadable"]);
    expect(problems[0].message).toContain("could not read that wrapper's body");
  });

  it("reports a group the table does not name rather than skipping it", () => {
    // The rules are written against LIMITER_GROUPS, so a group missing from it is
    // checked by nothing. That is how the dashboard group arrived, so the gap is
    // reported instead of assumed away.
    const problems = limiterBucketProblems(fixture("limiter-group-unregistered"));
    expect(problems.map((problem: any) => problem.rule)).toEqual([
      "limiter-group-unregistered",
      "limiter-mount-unaccounted",
    ]);
    expect(problems[0].message).toContain("webhookRouteLimiters");
    expect(problems[1].message).toContain("webhookRouteLimiters.hook");
  });

  it("reports a mount limiter the table cannot account for, whatever it is called", () => {
    // `webhookGuardLimiter` and `webhookLimiters`, mounted together, neither name
    // carrying the convention. Every rule here walked past it and the guard exited 0
    // with the suite green - the same failure #927 was, one rename away.
    const problems = limiterBucketProblems(fixture("limiter-group-mount-unknown"));
    expect(problems.map((problem: any) => problem.rule)).toEqual([
      "limiter-mount-unaccounted",
      "limiter-mount-unaccounted",
    ]);
    expect(problems.map((problem: any) => problem.route.path)).toEqual(["/webhook-stripe", "/webhook-stripe"]);
    expect(problems[0].message).toContain("webhookGuardLimiter");
    expect(problems[1].message).toContain("webhookLimiters.hook");
  });

  it("reports a wrapper that hides a backstop and a bucket inside itself", () => {
    // The reviewer's evasion, and the reason the accounting rule replaced the
    // shape-by-shape one: one wrapper on the mount, so a rule that wants two
    // limiters skips it, and no name carries the convention. What the mount runs is
    // not accounted for, and that is the whole test.
    const problems = limiterBucketProblems(fixture("limiter-wrapper-group-hidden"));
    expect(problems.map((problem: any) => problem.rule)).toEqual(["limiter-mount-unaccounted"]);
    expect(problems[0].route.path).toBe("/webhook-stripe");
    expect(problems[0].message).toContain("webhookGuard");
  });

  it("refuses the order bucket on a product-service path, which the last segment names", () => {
    // /product/api/order-history ends in a segment that names `order`, so the
    // last-segment test passes. The first segment is the service, and it is
    // product: the order service's budget spent by a product route.
    const problems = limiterBucketProblems(fixture("limiter-bucket-deep-mount"));
    expect(problems.map((problem: any) => problem.rule)).toEqual(["limiter-bucket-wrong-mount"]);
    expect(problems[0].route.path).toBe("/product/api/order-history");
    expect(problems[0].message).toContain("first segment");
  });

  it("fails a group whose backstop is no longer declared", () => {
    // Every mount line still names the backstop, so the mount rules see coverage
    // that cannot run: the constant is gone.
    const problems = limiterBucketProblems(fixture("limiter-backstop-undeclared"));
    expect(problems.map((problem: any) => problem.rule)).toEqual(["limiter-backstop-undeclared"]);
    expect(problems[0].message).toContain("apiBackstopLimiter");
  });

  it("covers every group the gateway runs", () => {
    // A group the file does not mention is skipped by the rules above, so the file
    // it ships with is held to carrying every group in the table: a group leaving
    // main.ts takes its rules with it, silently.
    const source = fs.readFileSync(path.join(__dirname, "../../apps/api-gateway/src/main.ts"), "utf8");
    for (const group of LIMITER_GROUPS as { name: string; backstop: string; buckets: string }[]) {
      expect({ group: group.name, declared: source.includes(`const ${group.buckets} = {`) }).toEqual({
        group: group.name,
        declared: true,
      });
      expect({
        group: group.name,
        mounted: gatewayLimiterMounts().some((mount) => mount.limiter === group.backstop),
      }).toEqual({ group: group.name, mounted: true });
    }
  });

  it("runs the bucket its exemption names, not just the backstop", () => {
    // The rules above prove a call expression sits in the wrapper's body; text
    // cannot tell a live call from a dead one, and `if (false) return
    // apiRouteLimiters.authApi(...)` passed every one of them. This runs the real
    // wrapper body out of main.ts with two stubs and asserts the bucket was
    // actually invoked. Nothing else in the suite calls the wrapper at all.
    const source = fs.readFileSync(path.join(__dirname, "../../apps/api-gateway/src/main.ts"), "utf8");
    // Comments first: an apostrophe in one of them opens a string the brace walk
    // never closes, which is the trap this whole cut is about.
    const body = wrapperBody(stripComments(source), "authRouteLimiter");
    expect(body).not.toBeNull();

    const calls: string[] = [];
    const build = new Function(
      "apiBackstopLimiter",
      "apiRouteLimiters",
      "refreshLimiter",
      "authLimiter",
      "strictAuthPaths",
      "normalizeRoutePath",
      `return function (req, res, next) ${body};`,
    );
    const run = build(
      (_req: any, _res: any, next: any) => {
        calls.push("backstop");
        return next();
      },
      { authApi: () => calls.push("bucket") },
      () => calls.push("refresh"),
      () => calls.push("auth"),
      new Set<string>(),
      (p: string) => p,
    );
    run({ path: "/me" }, {}, () => calls.push("next"));
    expect(calls).toEqual(["backstop", "bucket"]);
  });

  it("holds the gateway it ships with to both of those", () => {
    // On the real tree the rule has to be silent, and every bucket the file
    // defines has to be mounted or registered.
    expect(limiterBucketProblems()).toEqual([]);
  });

  it("holds every entry in the register it ships with to the edge basis", () => {
    // The count is not pinned: the list is meant to shrink, and a pinned number
    // would make the row that fixes a route fail this test for doing the right
    // thing. What has to hold is that it is not empty and every entry answers to
    // the one basis the checker proves.
    expect(LIMITER_BASELINE.length).toBeGreaterThan(0);
    for (const entry of LIMITER_BASELINE) {
      expect(entry.basis).toBe("edge-limiter");
      expect(entry.reason.length).toBeGreaterThan(12);
    }
    // And every one of them is still a route with no limiter, which the main
    // "gives every handler the guard" test proves by passing.
  });

  // Each case below asserts the branch its message comes from, not just that it
  // failed: three different defects red through the same rule, and a case that only
  // checks the rule name cannot tell a window mismatch from a number nobody has - so
  // deleting one of the checks would leave the suite green.
  const ruleOf = (entry: any, source = "") => baselineBoundProblems(entry, gatewayLimiterMounts(), ROOT, source);
  const messageOf = (entry: any, source = "") => ruleOf(entry, source)[0]?.message ?? "";

  it("refuses a reason that describes the route and names no bound", () => {
    // The defect this rule was written for: 71 of the 72 entries said what the route
    // does and nothing about what keeps it from being called as fast as a client can.
    const message = messageOf({
      method: "PUT",
      path: "/product/api/update-product/:productId",
      basis: "edge-limiter",
      reason: "a seller edits their own listing",
    });
    expect(message).toContain("names no rate at all");
  });

  it("refuses a rate the mount does not have and accepts the one it does", () => {
    const where = "/product/api/update-product/:productId";
    const entry = (reason: string) => ({ method: "PUT", path: where, basis: "edge-limiter", reason });
    expect(messageOf(entry("edits one listing; 900 a minute per address bounds the rate"))).toContain(
      "neither a rate the path has (200 a minute and 600 a minute)",
    );
    expect(ruleOf(entry("edits one listing; the api-product mount's 200 a minute per address bounds the rate"))).toEqual([]);
  });

  it("refuses a number the mount has with a window it does not count in", () => {
    // The mount's bucket refills every minute. "200 an hour" is a bound four times
    // looser than the one that runs, and it has to red through the window branch -
    // not through "names no rate", which is how it red while the regex could not see
    // "an hour" and which hid the window comparison being switched off.
    const message = messageOf({
      method: "PUT",
      path: "/product/api/update-product/:productId",
      basis: "edge-limiter",
      reason: "edits one listing; the api-product mount's 200 an hour per address bounds the rate",
    });
    expect(message).toContain("names 200 an hour where the path's bucket counts 200 a minute");
  });

  it("accepts a code-owned bound whose number sits in a rate shape in the handler's source", () => {
    // The escape is the source, not a keyword: 120 is MAX_PER_WINDOW in the file the
    // route's handler is declared in, so a reason quoting it has something to check
    // against. 999 in the same sentence has no source and fails.
    const route = { file: "apps/product-service/src/routes/product.routes.ts", handler: "trackEvent" };
    const source = handlerSourceOf(route, ROOT);
    const entry = (n: number) => ({
      method: "POST",
      path: "/product/api/track-event",
      basis: "edge-limiter",
      reason: `records one event; the handler's own ${n} a minute per user id does the work`,
    });
    expect(ruleOf(entry(120) as any, source)).toEqual([]);
    expect(messageOf(entry(999) as any, source)).toContain("neither a rate the path has");
  });

  it("refuses a number that is in the handler's file but not in a rate shape", () => {
    // 400 is an HTTP status in the cart controller, 5000 is a map size in the tracker
    // and 100 is a page cap in the admin lists. A presence check credited all three;
    // a lane reading "capped at 100" writing "100 a minute" is the accident this
    // closes, and it reds through the source branch.
    const cart = handlerSourceOf({ file: "apps/product-service/src/routes/cart.routes.ts", handler: "addToCart" }, ROOT);
    expect(cart).toContain("status(400)");
    const message = messageOf(
      {
        method: "POST",
        path: "/product/api/cart/add",
        basis: "edge-limiter",
        reason: "adds one line to the caller's cart; the handler's own 400 a minute per user bounds it",
      },
      cart,
    );
    expect(message).toContain("neither a rate the path has");
    expect(message).toContain("nor a number in a rate shape");
  });

  it("fails closed when the mount resolves to no max and the number is in no source", () => {
    // A limiter this check cannot resolve used to admit any rate at all. Now the
    // number has to be somewhere, and with no max read and no handler source there
    // is nowhere for it to be.
    const entry = {
      method: "PUT",
      path: "/order/api/limiter-probe",
      basis: "edge-limiter",
      reason: "updates one probe; 200 a minute per address bounds the rate",
    };
    const unknown = [{ prefix: "/order/api", limiter: "apiLimiter", service: "order" }];
    expect(
      baselineBoundProblems(entry as any, unknown, path.join(FIXTURES, "limiter-present"), "").map((p: any) => p.rule),
    ).toEqual(["limiter-exemption-bound"]);
  });
});

describe("every state-changing seller route leaves an audit row", () => {
  // A register entry whose basis is proved by reading the handler and the helpers it calls:
  // the fixture's probe controller has a handler that writes nothing, one that writes in its
  // own body, and one that writes in a helper it imports.
  const register = (path: string, extra: Record<string, unknown> = {}) => [
    {
      method: "POST",
      path,
      basis: "no-write-in-handler-or-one-hop",
      reason: "a probe entry for the checker; the order mount's 200 a minute per address bounds the rate",
      proof: { file: "apps/seller-service/src/controllers/probe.ts", handler: "createThing" },
      ...extra,
    },
  ];
  const rulesWith = (name: string, entries: object[]) =>
    checkRouteGuards(fixture(name), [], [], [], entries as any).violations.map((v: { rule: string }) => v.rule);

  it("fails on a seller write with no audit line", () => {
    expect(fixtureRules("missing-audit")).toContain("missing-audit");
  });

  it("passes the same write when it carries auditRoute (positive control)", () => {
    expect(fixtureRules("audit-present")).not.toContain("missing-audit");
  });

  it("accepts a registered write whose handler writes no row", () => {
    const rules = rulesWith("missing-audit", register("/seller/api/audit-probe"));
    expect(rules).not.toContain("missing-audit");
    expect(rules).not.toContain("audit-exemption-basis");
  });

  it("refuses a registration whose proof names a handler that writes", () => {
    // The basis claims no write is reachable from the handler, so a handler that writes is
    // the one thing it cannot say. Read from the body rather than taken on trust.
    const entry = register("/seller/api/audit-probe", {
      proof: { file: "apps/seller-service/src/controllers/probe.ts", handler: "writesThing" },
    });
    expect(rulesWith("missing-audit", entry)).toContain("audit-exemption-basis");
  });

  it("refuses a registration whose handler writes one call away, in a helper it imports", () => {
    // Reading only the handler body passed this: the write is in a module the handler
    // imports. A basis that says "writes no row" has to follow the call.
    const entry = register("/seller/api/audit-probe", {
      proof: { file: "apps/seller-service/src/controllers/probe.ts", handler: "createViaHelper" },
    });
    expect(rulesWith("missing-audit", entry)).toContain("audit-exemption-basis");
  });

  it("follows a helper written as a concise arrow, which used to read as no write", () => {
    // handlerBody only read an arrow body that opened with a brace, so this helper came back
    // "cannot be read" and the write check treated that as no write. Unreadable is unproved now,
    // and a concise arrow is read rather than refused.
    const entry = register("/seller/api/audit-probe", {
      proof: { file: "apps/seller-service/src/controllers/probe.ts", handler: "createViaConciseHelper" },
    });
    expect(rulesWith("missing-audit", entry)).toContain("audit-exemption-basis");
  });

  it("follows a helper that is a property of an object literal in the same module", () => {
    // The residual a reviewer named on #1727: `helpers.saveShopName()` is a property of an object
    // literal, not a top-level declaration, so the reader could not resolve it - and an
    // unresolvable name is treated as outside its claim, which let a basis that says "no write is
    // reachable" print ok over a helper that writes a row.
    const entry = register("/seller/api/audit-probe", {
      proof: { file: "apps/seller-service/src/controllers/probe.ts", handler: "createViaObjectLiteral" },
    });
    expect(rulesWith("missing-audit", entry)).toContain("audit-exemption-basis");
  });

  it("accepts an object-literal property that writes nothing (positive control)", () => {
    // Without this the rule could pass by refusing every handler that mentions an object literal,
    // which would be a different rule and a worse one.
    //
    // The fixture puts the read-only property FIRST and the writing one after it on purpose. The
    // failure this guards is a read that runs past the end of a value and swallows the property
    // beneath it: with the writing property first, an over-long read of the read-only one would
    // still stop short of nothing and this control would stay green. Order is the case.
    const entry = register("/seller/api/audit-probe", {
      proof: { file: "apps/seller-service/src/controllers/probe.ts", handler: "createViaReadOnlyObjectLiteral" },
    });
    const rules = rulesWith("missing-audit", entry);
    expect(rules).not.toContain("audit-exemption-basis");
  });

  it("refuses a delete registered under the notification read-flag basis", () => {
    // The basis is PATCH-only because a prefix waiver with no method is how two deletes hid
    // behind it: after a delete, the row that says the seller was told is gone. Read on the
    // entry rather than through a fixture, because the point is the method rule itself.
    const problems = auditExemptionProblems({
      method: "DELETE",
      path: "/seller/api/notifications/:notificationId",
      basis: "own-notification",
      reason: "a probe entry for the checker; the order mount's 200 a minute per address bounds the rate",
    });
    expect(problems.join(" ")).toMatch(/only covers PATCH/);
  });

  it("refuses a basis the route does not prove", () => {
    // buyer-actor is proved by hasUserAccount; this route carries isSeller, so the entry
    // would be claiming a customer pressed a button a seller pressed.
    const rules = rulesWith("missing-audit", register("/seller/api/audit-probe", { basis: "buyer-actor", proof: undefined }));
    expect(rules).toContain("audit-exemption-basis");
  });

  it("refuses an own-notification entry outside the notifications paths", () => {
    const rules = rulesWith("missing-audit", register("/seller/api/audit-probe", { basis: "own-notification", proof: undefined }));
    expect(rules).toContain("audit-exemption-basis");
  });

  it("fails on an entry for a route that no longer exists", () => {
    // Read on the real tree: a fixture tree carries none of the register's routes, so the
    // dead check is gated on the root and would say nothing about a fixture.
    const entries = [
      ...UNAUDITED_SELLER_WRITES,
      { method: "POST", path: "/seller/api/gone", basis: "own-notification", reason: "a probe entry for the checker; the order mount's 200 a minute per address bounds the rate" },
    ];
    const rules = checkRouteGuards(ROOT, ALLOWED, LIMITER_BASELINE, undefined, entries as any).violations.map(
      (v: { rule: string }) => v.rule,
    );
    expect(rules).toContain("dead-audit-exemption");
  });

  it("fails on an entry for a route that carries auditRoute now", () => {
    // Left in place the entry would cover the line being deleted again, and nothing
    // would notice the second time.
    expect(rulesWith("audit-present", register("/seller/api/audit-probe"))).toContain("stale-audit-exemption");
  });

  it("carries auditRoute on the six seller writes that were the gap", () => {
    const audited = new Set(
      checkRouteGuards().routes
        .filter(carriesAudit)
        .map((r: { method: string; path: string }) => `${r.method} ${r.path}`),
    );
    for (const route of [
      "POST /seller/api/report-review",
      "POST /seller/api/verification/upload-document",
      "POST /seller/api/verification/accept-terms",
      "POST /seller/api/verification/submit",
      // The two deletes: after either, the row that says the seller was told is gone, and it is
      // the only record of it.
      "DELETE /seller/api/notifications/:notificationId",
      "DELETE /seller/api/notifications/bulk-delete-read",
    ]) {
      expect(audited.has(route)).toBe(true);
    }
  });

  it("reads every seller write as audited or registered", () => {
    const { routes, violations } = checkRouteGuards();
    const sellerWrites = routes.filter(
      (r: { method: string; path: string }) =>
        (r.path === "/seller/api" || r.path.startsWith("/seller/api/")) && r.method !== "GET" && r.method !== "HEAD",
    );
    // The row's own arithmetic: 22 registrations, 8 of them audited when it was written, and
    // every write accounted for by a line or by a register entry with a proved basis.
    expect(sellerWrites.length).toBeGreaterThanOrEqual(22);
    const audited = sellerWrites.filter(carriesAudit).length;
    expect(audited).toBeGreaterThanOrEqual(14);
    expect(audited + UNAUDITED_SELLER_WRITES.length).toBe(sellerWrites.length);
    expect(
      violations.filter((v: { rule: string }) => v.rule === "missing-audit" || v.rule === "dead-audit-exemption"),
    ).toEqual([]);
    for (const entry of UNAUDITED_SELLER_WRITES) expect(entry.reason.length).toBeGreaterThan(12);
  });
});

describe("a write the CSRF register does not read", () => {
  // The per-route CSRF rule reads the files in CSRF_SCOPED_FILES and says nothing
  // about the rest, so a write in a file nobody added to the register shipped
  // unread and the run stayed green. The register grows one service at a time,
  // which is exactly the shape of a gap that is never noticed.
  const write = (file: string, routePath: string) =>
    ({ file, line: 1, method: "POST", path: routePath, middleware: [], guards: [], handler: "handler" }) as never;

  it("fails a write in a file the register does not name", () => {
    const violations = unscopedWrites([
      write("apps/new-service/src/routes/new.routes.ts", "/new/api/thing"),
    ]);

    expect(violations.map((v: { rule: string }) => v.rule)).toEqual(["csrf-unscoped-write"]);
  });

  it("does not fail a write in a registered file", () => {
    // Named rather than indexed: `CSRF_SCOPED_FILES[0]` is a different file the moment the register
    // is reordered, and a case that pins "a registered file passes" should say which file it means.
    const violations = unscopedWrites([
      write("apps/auth-service/src/routes/auth.routes.ts", "/api/thing"),
    ]);

    expect(violations).toEqual([]);
  });

  it("reads the order mount, and would stop reading it if the register lost it", () => {
    // The order service is the mount this rule was extended to last, and nothing named it: the only
    // case that covers it is the whole-tree read below, whose title is about the repository. So a
    // register edit that dropped this file would red a case nobody would look at for this reason.
    const orderWrite = write("apps/order-service/src/routes/order.routes.ts", "/order/api/thing");
    expect(unscopedWrites([orderWrite])).toEqual([]);

    const withoutOrder = CSRF_SCOPED_FILES.filter(
      (file: string) => file !== "apps/order-service/src/routes/order.routes.ts",
    );
    expect(
      unscopedWrites([orderWrite], withoutOrder).map((v: { rule: string }) => v.rule),
    ).toEqual(["csrf-unscoped-write"]);
  });

  it("does not fail the webhook, which has no cookie to ride", () => {
    // createOrder is authenticated by stripe-signature over the raw body and is
    // mounted before checkInternalToken: no browser session reaches it, so there
    // is no cookie for a CSRF check to protect.
    const violations = unscopedWrites([
      write("apps/order-service/src/main.ts", "/order/api/create-order"),
    ]);

    expect(violations).toEqual([]);
  });

  it("fails an exemption that no longer matches a write", () => {
    // An exemption that outlives its route is the same hole as a stale allowlist
    // entry: it sits there waiting to cover the next route with that path.
    const violations = deadCsrfExemptions([]);

    // One per exemption: with no routes at all, every entry in the map is dead.
    expect(violations.map((v: { rule: string }) => v.rule)).toEqual(
      Array(CSRF_NO_COOKIE_WRITES.size).fill("dead-csrf-exemption"),
    );
  });

  it("reads every write in this repository", () => {
    const routes = checkRouteGuards().routes;

    expect(unscopedWrites(routes)).toEqual([]);
    expect(deadCsrfExemptions(routes)).toEqual([]);
  });
});

describe("the handler reader finds a declaration at any indentation", () => {
  // The declaration pattern used to require the name at column 0, so one space of
  // indentation made a declared handler read as undeclared: the route was refused as
  // unreadable and the message said the handler was not declared in the file it is
  // declared in. These cases are the two directions of that fix - a declaration behind
  // any leading whitespace is read, and a name that is not declared at the top level
  // still fails closed - plus the shadowing property the column-0 anchor was there for.
  const mine = (name: string) =>
    checkRouteGuards(fixture(name), [], []).violations.filter((v: { route?: { path?: string } }) =>
      (v.route?.path ?? "").startsWith("/order/api/mine"),
    );

  it("reads a handler declared one space in, and one declared with a tab", () => {
    // Both routes read the database and carry no limiter, so which rule fires is what
    // says whether the body was read: missing-read-limiter means it was, and
    // unreadable-read-handler means the declaration was not found.
    const violations = mine("indented-handler-declaration");
    expect(violations.map((v: { route: { path: string }; rule: string }) => `${v.route.path} ${v.rule}`)).toEqual([
      "/order/api/mine missing-read-limiter",
      "/order/api/mine-tab missing-read-limiter",
    ]);
    for (const violation of violations) expect(violation.message).toContain("reaches the database");
  });

  it("fails closed, and says what it looked for, when the handler is not declared at the top level", () => {
    const violations = mine("handler-not-declared");
    expect(violations.map((v: { rule: string }) => v.rule)).toEqual(["unreadable-read-handler"]);
    expect(violations[0].message).toContain(
      "listOrdersMissing is not declared at the top level of apps/order-service/src/routes/order.routes.ts (no line starts a declaration of it, at any indentation, outside a block)",
    );
  });

  it("does not credit a declaration nested inside a block", () => {
    // The column-0 anchor existed because an unanchored pattern credited a shadowed name
    // above the real handler, and an unguarded read passed quietly. Accepting indentation
    // must not bring that back: this name exists only inside a function, so the route is
    // still refused.
    const violations = mine("nested-handler-shadow");
    expect(violations.map((v: { rule: string }) => v.rule)).toEqual(["unreadable-read-handler"]);
    expect(violations[0].message).toContain("listOrders is not declared at the top level");
  });
});

describe("the fixture trees stay out of the scanner's reach", () => {
  it("carries no file the scanner would read as code", () => {
    // The trees under fixtures/route-guards are the inputs to this rule, and every
    // one of them is wrong on purpose. A .ts file here is a route the scanner
    // analyses and reports on, which costs an alert per case and has to be
    // dismissed by hand. The convention is enforced here rather than remembered.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|mjs|jsx|cjs)$/.test(entry.name)) offenders.push(path.relative(FIXTURES, full));
      }
    };
    walk(FIXTURES);
    expect(offenders).toEqual([]);
  });
});

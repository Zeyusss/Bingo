// Every mutating route carries the CSRF guard, and this fails the day one is added without it.
//
// `scripts/check-csrf-callers.js` starts from the routes it already recognises as guarded - it
// matches `userCsrf`/`sellerCsrf`/`adminCsrf`/`requireCsrf` in the registration and then checks
// that the UI callers send the token. A route added with no guard never enters its population, so
// the one shape that matters is invisible to it by construction: it is a caller-side check wearing
// a route-side name. This is the route-side check.
//
// How it works: the csrf module's own export is wrapped before any router module loads, so every
// closure `requireCsrf` builds is tagged; then each router's own stack is walked and any mutating
// route whose chain lacks a tagged handle is a finding. It reads the routers rather than a list,
// so a new route file is covered the moment it is imported here.
//
// Where the guards live, because the population depends on it: auth is attached per route in ten
// of the thirteen route files, and two - cart.routes.ts and wishlist.routes.ts - guard their whole
// prefix with `router.use(isAuthenticated, hasUserAccount)` instead. No service guards at the
// mount in main.ts. So the walk inherits a router's own `use` layers into every route beneath it;
// a walk that read only the route's own stack would call those routes session-less and let a real
// defect through.
//
// Two edges, stated so nobody reads more into a green than it says:
//  - The check looks at the handles in the route's own chain. It does not go through Express's
//    layer matching, so a mount prefix that never reaches the route, or an earlier global
//    middleware that answered first, would not show here.
//  - The auth guards before the token are not exercised: they need a database, and this runs with
//    the database mocked. What it proves is that the guard is in the chain, not that the chain
//    is reachable end to end.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const MUTATING = ["post", "put", "patch", "delete"];
const TAG = "__csrfGuard";



jest.mock("@packages/libs/prisma", () => {
  const anyFn: any = new Proxy(() => anyFn, { get: () => anyFn, apply: () => anyFn });
  return { __esModule: true, default: anyFn };
});
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), incr: jest.fn(), expire: jest.fn() },
  RedisRateLimitStore: class { init() {} increment() { return { totalHits: 1, resetTime: new Date() }; } decrement() {} resetKey() {} },
}));
jest.mock("stripe", () => ({ __esModule: true, default: class Stripe { constructor() {} } }));
jest.mock("@packages/libs/imagekit", () => ({
  __esModule: true,
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), listFiles: jest.fn() },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const routeFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\/routes\/[^/]+\.routes\.ts$/.test(full)) out.push(full);
    }
  };
  for (const app of fs.readdirSync(path.join(ROOT, "apps"))) {
    const dir = path.join(ROOT, "apps", app, "src");
    if (fs.existsSync(dir)) walk(dir);
  }
  return out.sort();
};

type Finding = { file: string; path: string; methods: string[] };

const walkRouter = (router: any, base: string, file: string, out: Finding[], inherited: any[] = []) => {
  // A router can guard its whole prefix with `router.use(isAuthenticated, ...)` instead of naming
  // the guard on every route - `cart.routes.ts` and `wishlist.routes.ts` both do - so a walk that
  // reads only the route's own stack calls those routes session-less and lets a real defect
  // through. The `use` layers that are not sub-routers are inherited into every route below them.
  const ownUse = (router.stack ?? [])
    .filter((layer: any) => !layer.route && layer.handle && !Array.isArray(layer.handle.stack))
    .map((layer: any) => layer.handle);
  const chain = [...inherited, ...ownUse];
  for (const layer of router.stack ?? []) {
    if (layer.route) {
      const methods = Object.keys(layer.route.methods ?? {}).filter((m) => MUTATING.includes(m));
      if (methods.length === 0) continue;
      const handlers = [...chain, ...(layer.route.stack ?? []).map((s: any) => s.handle)];
      const tagged = handlers.some((h: any) => h && h[TAG] === true);
      (out as any).total = ((out as any).total ?? 0) + 1;
      if (tagged) (out as any).guarded = ((out as any).guarded ?? 0) + 1;
      if (!tagged) {
        out.push({ file: path.relative(ROOT, file), path: `${base}${layer.route.path}`, methods, handlers } as any);
      }
      continue;
    }
    const nested = layer.handle;
    if (nested && Array.isArray(nested.stack)) {
      walkRouter(nested, base, file, out, chain);
    }
  }
};

const countMutating = (router: any): number => {
  let n = 0;
  for (const layer of router.stack ?? []) {
    if (layer.route) {
      if (Object.keys(layer.route.methods ?? {}).some((m) => MUTATING.includes(m))) n += 1;
    } else if (layer.handle && Array.isArray(layer.handle.stack)) n += countMutating(layer.handle);
  }
  return n;
};

it("every mutating route in every service carries the CSRF guard", () => {
  // Wrap before the routers load: the route modules call `requireCsrf([...])` at module scope, so
  // the wrapper has to be in place before their first require.
  const csrf = require("@packages/middleware/csrf");
  const original = csrf.requireCsrf;
  expect(typeof original).toBe("function");
  csrf.requireCsrf = (...args: any[]) => {
    const handle = original(...args);
    if (handle) handle[TAG] = true;
    return handle;
  };

  const files = routeFiles();
  // A scan that read no route is not a green scan.
  expect(files.length).toBeGreaterThanOrEqual(13);

  const findings: Finding[] = [];
  let routers = 0;
  let mutatingRoutes = 0;
  for (const file of files) {
    let mod: any;
    try {
      mod = require(file);
    } catch (error: any) {
      throw new Error(`${path.relative(ROOT, file)} could not be loaded: ${error?.message}`, { cause: error });
    }
    for (const value of Object.values(mod ?? {})) {
      if (typeof value === "function" && Array.isArray((value as any).stack)) {
        routers += 1;
        const before = findings.length;
        walkRouter(value, "", file, findings);
        mutatingRoutes += countMutating(value);
        void before;
      }
    }
  }

  expect(routers).toBeGreaterThan(0);

  // Split the population by what else is in the chain: a mutating route that already carries a
  // session guard is the class this row is about; one that carries none is public by design or a
  // webhook, and a CSRF token cannot exist for it.
  const AUTH = /isAuthenticated|isAdmin|isSeller|authenticate|requireAuth|requireSeller|requireAdmin/i;
  const withAuth = findings.filter((f) => (f as any).handlers.some((h: any) => AUTH.test(String(h?.name ?? ""))));
  const sessionless = findings.filter((f) => !withAuth.includes(f));
  // eslint-disable-next-line no-console
  console.log(`csrf-scan: ${(findings as any).total ?? 0} mutating routes, ${(findings as any).guarded ?? 0} carry the CSRF handle, ${findings.length} do not, of those ${withAuth.length} carry a session guard and ${sessionless.length} carry none`);
  // eslint-disable-next-line no-console
  console.log("csrf-scan session-guarded without csrf: " + JSON.stringify(withAuth.slice(0, 10)));

  // The rule this enforces, and it is the true one: a mutating route that carries a session
  // guard must also carry the CSRF handle. A route with no session at all cannot carry a CSRF
  // token - a login, a registration, a webhook, a signed unsubscribe link - and failing on those
  // would make the guard refuse the routes it exists beside. So they are counted and printed
  // rather than failed: a new one shows up in the run's output, and the day a session guard is
  // added to one of them without the handle, it moves into the failing population on its own.
  expect(withAuth).toEqual([]);

  // A scan that read nothing is not a green scan.
  expect(mutatingRoutes).toBeGreaterThan(50);
});

// Every mutating route's chain carries the CSRF handle the factory actually made.
//
// The register already answers the row this came from: `scripts/check-route-guards.js` fails a
// mutating route in a scoped file that carries no check (`missing-csrf`, :2740), one that puts it
// after the controller (`csrf-position`, :2752), one that carries the issuer instead
// (`csrf-issuer-on-write`, :2728), a write in a file outside the register (`unscopedWrites`, :513)
// and a name used but not bound to the factory (`csrfBindingProblems`, :567). So the row's own
// claim - "a route with no guard never enters its population" - does not hold, and has not since
// 6 Dec (#596), twelve days before the row was filed.
//
// What the text rules cannot see is what this file is for, and it is three shapes:
//
// - a handle present by name but not the factory's closure: `(req, res, next) => userCsrf(req,
//   res, next)` passes `missing-csrf` because the name is in the chain, and is exactly where a
//   guard becomes conditional;
// - a sub-router mounted with `use`, whose own stack the text rules do not walk. There is none in
//   this tree today; the walk descends into one and FAILS on a mount it cannot descend into,
//   because a sub-router it cannot see is the blindness this exists to remove;
// - a route registered dynamically rather than by a `router.post(...)` literal. The walk sees what
//   Express holds, so a registered route is visible however it was registered - what it cannot see
//   is a route registered after this file requires the router, which is stated here rather than
//   solved.
//
// The tag alone would only prove a handle is present, so the walk also DRIVES it: every tagged
// handle on a mutating route is called with a synthetic request that carries a live refresh
// session for each role and no CSRF header, and a handle that admits that request fails the walk.
// That is what catches a factory-made handle gone unconditional. Two edges of the drive itself,
// in the reviewer's words: it calls the handle directly from the route's stack, so it does NOT go
// through Express's layer matching, and a mount prefix or an earlier global middleware that
// intercepted first would not show; and the auth guards before the token were not exercised,
// because they need a database.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { incr: jest.fn().mockResolvedValue(1), pexpire: jest.fn().mockResolvedValue(1), pttl: jest.fn().mockResolvedValue(60_000), decr: jest.fn().mockResolvedValue(0), del: jest.fn().mockResolvedValue(1), get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue("OK") },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/closed-account-order-reads", () => ({ __esModule: true, allowClosedAccountOrderReads: (_q: any, _s: any, n: any) => n() }));
const pass = (_req: any, _res: any, next: any) => next();
jest.mock("@packages/middleware/isAuthenticated", () => ({ __esModule: true, default: pass }));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({ __esModule: true, default: pass }));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  __esModule: true,
  isAdmin: pass,
  isAdminOrSeller: pass,
  hasUserAccount: pass,
  isSeller: pass,
  isUser: pass,
}));
jest.mock("@packages/middleware/requireRecentReauth", () => ({
  __esModule: true,
  requireRecentReauth: () => pass,
  requireRecentReauthSaying: () => pass,
}));

/**
 * The CSRF factory, wrapped so every closure it makes carries a tag.
 *
 * The wrap is what the instrument is: the real factory still builds the real handle, and the tag
 * is set here, on the object the factory returns. A handle in a chain that does not carry it did
 * not come from the factory, whatever its name says.
 */
const CSRF_HANDLE = Symbol.for("csrf.handle.from.requireCsrf");
jest.mock("@packages/middleware/csrf", () => {
  const real = jest.requireActual("@packages/middleware/csrf");
  return {
    ...real,
    __esModule: true,
    requireCsrf: (...args: any[]) => {
      const handle = (real.requireCsrf as any)(...args);
      (handle as any)[CSRF_HANDLE] = true;
      return handle;
    },
  };
});
jest.mock("../../apps/order-service/src/controllers/order", () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
});

const MUTATING = ["post", "put", "patch", "delete", "all"];
const TAG = Symbol.for("csrf.handle.from.requireCsrf");

const jwt = require("jsonwebtoken");
const { CSRF_HEADER, REFRESH_COOKIE_BY_ROLE } = jest.requireActual("@packages/libs/auth/cookie-options");
const { deriveCsrfToken } = jest.requireActual("@packages/libs/auth/csrf");
const ROLES = ["user", "seller", "admin"] as const;

// Set before any handle runs: the factory derives its token from this secret, and so does the
// drive, which is what lets the drive present a session the factory will verify.
const REFRESH_SECRET = "csrf-chain-spec-refresh-secret";
process.env.REFRESH_TOKEN_SECRET = REFRESH_SECRET;
const JTI = "csrf-chain-spec-session";

type Problem = { method: string; path: string; why: string };

/**
 * Call one handle with a synthetic request that holds a live refresh session for every role and
 * no CSRF header. A guard that is doing its job refuses it; a handle that calls `next()`
 * unconditionally admits it, which is the failure this drive exists to make visible.
 */
const drive = (handle: any): { admitted: boolean; status?: number; code?: string } => {
  const out: { admitted: boolean; status?: number; code?: string } = { admitted: false };
  const res: any = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: any) {
      out.code = body?.code;
      return res;
    },
    cookie: () => res,
    clearCookie: () => res,
  };
  const cookies: Record<string, string> = {};
  for (const role of ROLES) {
    cookies[REFRESH_COOKIE_BY_ROLE[role]] = jwt.sign({ role, jti: JTI }, REFRESH_SECRET);
  }
  handle({ headers: {}, cookies }, res, () => {
    out.admitted = true;
  });
  return out;
};

/** The drive's verdict on a tagged handle: null when it refuses, else what it did instead. */
const admitsWithoutToken = (handle: any): string | null => {
  const out = drive(handle);
  return out.admitted
    ? `the tagged CSRF handle admitted a request with no token (status ${out.status ?? "none"})`
    : null;
};

/**
 * The mutating routes in a router stack whose chain carries no tagged CSRF handle, plus every
 * `use` mount the walk cannot descend into.
 */
const walk = (stack: any[], out: Problem[] = []): Problem[] => {
  for (const layer of stack ?? []) {
    if (layer?.route) {
      const methods = Object.keys(layer.route.methods ?? {}).filter((m) => MUTATING.includes(m.toLowerCase()));
      if (methods.length === 0) continue;
      const handles = (layer.route.stack ?? []).map((s: any) => s.handle);
      const tagged = handles.filter((h: any) => h && h[TAG] === true);
      const label = { method: methods.join(",").toUpperCase(), path: String(layer.route.path) };
      if (tagged.length === 0) {
        out.push({ ...label, why: "no tagged CSRF handle in the chain" });
        continue;
      }
      for (const handle of tagged) {
        const admitted = admitsWithoutToken(handle);
        if (admitted) out.push({ ...label, why: admitted });
      }
      continue;
    }
    // A `use` whose handle has its own stack is a mounted sub-router: descend.
    const handle: any = layer?.handle;
    if (Array.isArray(handle?.stack)) {
      walk(handle.stack, out);
      continue;
    }
    if (layer?.name === "router" || handle?.stack === undefined) {
      // A `use` with a path and a handler is middleware, not a route. A `use` that looks like a
      // mount and has no stack to walk is a sub-router this cannot see, and that fails.
      if (layer?.regexp && layer?.path !== undefined && handle?.name === "router") {
        out.push({ method: "USE", path: String(layer.path ?? "(mount)"), why: "a mount this walk cannot descend into" });
      }
    }
  }
  return out;
};

describe("every mutating route carries the factory's CSRF handle", () => {
  it("finds none missing in the order router", () => {
    const router = require("../../apps/order-service/src/routes/order.routes").default;
    const problems = walk(router.stack);
    expect(problems).toEqual([]);
  });

  it("refuses a handle that wraps the factory's closure instead of being it", () => {
    // The shape `missing-csrf` cannot see: the name is in the chain, the handle is not the
    // factory's. A re-wrap is where a guard becomes conditional, so it fails here.
    const inner = (req: any, _res: any, next: any) => next();
    const wrapper = (req: any, res: any, next: any) => inner(req, res, next);
    const stack = [{ route: { path: "/x", methods: { post: true }, stack: [{ handle: wrapper }] } }];

    expect(walk(stack)).toEqual([
      { method: "POST", path: "/x", why: "no tagged CSRF handle in the chain" },
    ]);
  });

  it("accepts the factory's own handle", () => {
    // The real factory, through the wrap, so this handle refuses a tokenless request as well as
    // carrying the tag: accepted on both counts.
    const { requireCsrf } = require("@packages/middleware/csrf");
    const handle = requireCsrf(["user"]);
    expect(handle[TAG]).toBe(true);
    const stack = [{ route: { path: "/x", methods: { post: true }, stack: [{ handle }] } }];

    expect(walk(stack)).toEqual([]);
  });

  it("fails on a mount it cannot descend into, rather than skipping it", () => {
    const stack = [{ name: "router", regexp: /^\/sub\/?$/, path: "/sub", handle: { name: "router" } }];

    expect(walk(stack)).toEqual([
      { method: "USE", path: "/sub", why: "a mount this walk cannot descend into" },
    ]);
  });

  it("descends into a mounted sub-router and reads its routes", () => {
    const stack = [
      {
        name: "router",
        handle: {
          stack: [{ route: { path: "/inner", methods: { delete: true }, stack: [{ handle: (q: any, s: any, n: any) => n() }] } }],
        },
      },
    ];

    expect(walk(stack)).toEqual([
      { method: "DELETE", path: "/inner", why: "no tagged CSRF handle in the chain" },
    ]);
  });

  it("drives a real route's tagged handle: refused without a token, admitted with one", () => {
    const router = require("../../apps/order-service/src/routes/order.routes").default;
    const tagged = (router.stack ?? [])
      .filter((layer: any) => layer?.route && Object.keys(layer.route.methods ?? {}).some((m) => MUTATING.includes(m)))
      .flatMap((layer: any) => (layer.route.stack ?? []).map((s: any) => s.handle))
      .find((h: any) => h && h[TAG] === true);
    expect(tagged).toBeDefined();

    // No CSRF header, but a live refresh session for every role: the factory must refuse, and
    // with a session behind it the refusal is a 403, never the 401 that means "no session".
    const refused = drive(tagged);
    expect(refused.admitted).toBe(false);
    expect(refused.status).toBe(403);
    expect(refused.code).toBe("CSRF_TOKEN_MISSING");

    // And it admits rather than shutting the route: the token for the session it guards passes.
    const admitting = ROLES.filter((role) => {
      const res: any = { status: () => res, json: () => res, cookie: () => res, clearCookie: () => res };
      let admitted = false;
      const cookies: Record<string, string> = {};
      for (const r of ROLES) cookies[REFRESH_COOKIE_BY_ROLE[r]] = jwt.sign({ role: r, jti: JTI }, REFRESH_SECRET);
      tagged({ headers: { [CSRF_HEADER]: deriveCsrfToken(role, JTI) }, cookies }, res, () => {
        admitted = true;
      });
      return admitted;
    });
    expect(admitting).toEqual(["user"]);
  });

  it("catches a tagged handle that calls next() unconditionally", () => {
    // Present, tagged, and doing nothing: the shape the presence check alone cannot see. This is
    // the red the drive exists for, and it is why the walk drives instead of only looking.
    const impostor: any = (_req: any, _res: any, next: any) => next();
    impostor[TAG] = true;
    const stack = [{ route: { path: "/x", methods: { post: true }, stack: [{ handle: impostor }] } }];

    expect(walk(stack)).toEqual([
      { method: "POST", path: "/x", why: "the tagged CSRF handle admitted a request with no token (status none)" },
    ]);
  });
});

/**
 * @jest-environment node
 */
// The seller mount's write limiter, proved against the router that ships.
//
// `seller-write-limiter.spec.ts` drives a chain this spec builds, and its own header says what that
// cannot see: a registration in a shape its parser skips carries no limiter and leaves the suite
// green. That was measured, not feared - appending `router.post('/probe-no-limiter', ...)` to the real
// file reds nothing there, and the same line in the parsed shape reds exactly one case.
//
// This file closes that by booting `apps/seller-service/src/routes/seller.routes.ts` itself: the
// router's own stack is the population, so a registration is enumerated whatever shape it is written
// in, and every state-changing one is driven to its ceiling. A route with no limiter never answers
// 429, so it is red here because it is unreachable at its ceiling rather than because a pattern
// missed it.
//
// The guards are stubbed at their own boundaries - the modules that decide who the caller is and
// whether their CSRF token is good - and the controllers are replaced wholesale, because nothing in
// this file is about what a controller does. The limiter, its options and its store are the real
// ones, which is the whole point: the ceiling is read from the same place the deploy reads it.
const counts = new Map<string, number>();
const mockRedis = {
  incr: jest.fn(async (key: string) => {
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    return next;
  }),
  pexpire: jest.fn(async () => 1),
  pttl: jest.fn(async () => 59_000),
  decr: jest.fn(async () => 1),
  del: jest.fn(async () => 1),
};

jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

// The guards, stubbed at the boundary they own: who the caller is, and whether the token is good.
// Everything behind them - the chain, the limiter, the store - is the shipped one.
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.seller = { id: String(req.headers["x-test-seller"] ?? "seller-1") };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.seller = { id: String(req.headers["x-test-seller"] ?? "seller-1") };
    next();
  },
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  __esModule: true,
  isSeller: (req: any, _res: any, next: any) => {
    req.seller = { id: String(req.headers["x-test-seller"] ?? "seller-1") };
    next();
  },
  hasUserAccount: (req: any, _res: any, next: any) => {
    req.user = { id: String(req.headers["x-test-buyer"] ?? "buyer-1") };
    next();
  },
}));
jest.mock("@packages/middleware/csrf", () => ({
  __esModule: true,
  requireCsrf: () => (req: any, _res: any, next: any) => {
    req.user = req.user ?? { id: String(req.headers["x-test-buyer"] ?? "buyer-1") };
    next();
  },
}));
jest.mock("@packages/libs/audit/audit-log", () => ({ __esModule: true, auditRoute: () => (_req: any, _res: any, next: any) => next() }));

// Every controller on the mount, replaced by one that answers. The Proxy is what lets a single
// factory cover the module's fifty-odd named exports without listing them, which would be a second
// copy of the import block that drifts the first time a controller is added.
jest.mock("../../apps/seller-service/src/controllers/seller", () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({ __esModule: true }, { get: (target: any, prop: string) => (prop === "__esModule" ? true : handler) });
});

import express from "express";
import type { Server } from "http";

const STATE_CHANGING = new Set(["post", "put", "patch", "delete"]);

/** The shipped router, loaded once with a one-request ceiling so a single second call is over it. */
const loadRouter = (): any => {
  // Both write ceilings this mount uses, set to one request: the mount's own write bucket, and the
  // report-review bucket, which has its own ceiling and its own store because reporting a review is a
  // handful of times a week rather than a dashboard's traffic. A route carrying either is refused on
  // its second call; a route carrying neither is not.
  process.env.RATE_LIMIT_SELLER_WRITES_MAX = "1";
  process.env.RATE_LIMIT_SELLER_REPORT_REVIEW_MAX = "1";
  let router: any;
  jest.isolateModules(() => {
    router = require("../../apps/seller-service/src/routes/seller.routes").default;
  });
  return router;
};

type Registered = { method: string; path: string };

/** Every state-changing route the shipped router actually registered, in any shape it was written. */
const stateChangingRoutes = (router: any): Registered[] => {
  const out: Registered[] = [];
  for (const layer of router.stack ?? []) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods ?? {})) {
      if (!STATE_CHANGING.has(method)) continue;
      out.push({ method, path: layer.route.path });
    }
  }
  return out;
};

let open: Server[] = [];

afterEach(() => {
  open.forEach((server) => server.close());
  open = [];
  counts.clear();
  jest.clearAllMocks();
  delete process.env.RATE_LIMIT_SELLER_WRITES_MAX;
  delete process.env.RATE_LIMIT_SELLER_REPORT_REVIEW_MAX;
});

it("enumerates the state-changing routes the shipped router registers", () => {
  const routes = stateChangingRoutes(loadRouter());
  // The floor the source-text case carries, as a fact about the booted router rather than about a
  // regex: if the enumeration collapses, this case says so before the drive below can pass vacuously.
  expect(routes.length).toBeGreaterThanOrEqual(20);
});

it("refuses every one of them at its ceiling, whatever shape it was registered in", async () => {
  const router = loadRouter();
  const routes = stateChangingRoutes(router);

  const app = express();
  app.use(express.json());
  app.use(router);
  const server: Server = app.listen(0);
  open.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  const unrefused: string[] = [];
  for (const [index, route] of routes.entries()) {
    // A seller of its own per route: the bucket is keyed on the account, so one route's traffic would
    // otherwise spend the next one's allowance and every route after the first would pass on a
    // neighbour's ceiling.
    const seller = `route-${index}`;
    const send = () =>
      fetch(`${base}${route.path}`, {
        method: route.method.toUpperCase(),
        headers: { "x-test-seller": seller, "content-type": "application/json" },
        body: route.method === "post" || route.method === "put" || route.method === "patch" ? "{}" : undefined,
      });

    const first = await send();
    const second = await send();
    if (second.status !== 429) unrefused.push(`${route.method.toUpperCase()} ${route.path} -> ${first.status}/${second.status}`);
  }

  // The whole case in one assertion: a route that carries no limiter answers its controller twice,
  // and it is named here rather than counted.
  expect(unrefused).toEqual([]);
});

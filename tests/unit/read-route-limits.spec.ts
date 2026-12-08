// The reads that carry a limiter, and the bucket each one counts on (row 289).
//
// Two of them are GETs that change state, so each carries its own origin check
// and its own limiter. The third writes nothing and is here for the opposite
// reason: an authenticated admin read with no ceiling is a loop with no ceiling,
// which is what the analyzer flagged on the commission-rate read. This file
// drives the real routers: the Redis key each request counts on is read back, and
// the ceiling is driven with a real counter rather than a mocked answer, so the
// number the route refuses at is the number asserted.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: jest.fn().mockResolvedValue(1),
    pexpire: jest.fn().mockResolvedValue(1),
    pttl: jest.fn().mockResolvedValue(60_000),
    decr: jest.fn().mockResolvedValue(0),
    del: jest.fn().mockResolvedValue(1),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue("OK"),
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "user-1" };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "user-1" };
    next();
  },
}));
// The route is a write now, so a CSRF check sits in front of its limiter. This file is
// about the bucket and the ceiling, so the check passes through here rather than being
// exercised: it is pinned by tests/unit/recommendation-route-is-a-write.spec.ts, which
// drives the real chain and asserts the check's presence and its order. That spec is the
// only thing standing between this stub and a route that carries no CSRF check at all, so
// it moves with this file or not at all.
jest.mock("@packages/middleware/csrf", () => ({
  requireCsrf: () => (_req: any, _res: any, next: any) => next(),
  CSRF_FAILURE_CODE: "CSRF_TOKEN_MISSING",
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
  isUser: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));
const asHandler = () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
};
jest.mock("../../apps/recommendation-service/src/controllers/recommendation", () => asHandler());
jest.mock("../../apps/admin-service/src/controllers/admin", () => asHandler());

import express from "express";
import { once } from "events";
import redis from "@packages/libs/redis";

const r = redis as any;
const ALLOWANCE = 60;

const serve = async (router: any) => {
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = app.listen(0);
  await once(server, "listening");
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};

beforeEach(() => {
  jest.clearAllMocks();
  r.incr.mockResolvedValue(1);
  r.pexpire.mockResolvedValue(1);
  r.pttl.mockResolvedValue(60_000);
});

describe("the recommendation read", () => {
  let server: any;
  let call: () => Promise<Response>;

  beforeAll(async () => {
    const router = require("../../apps/recommendation-service/src/routes/recommendation.routes").default;
    const started = await serve(router);
    server = started.server;
    const base = started.base;
    call = () =>
      fetch(`${base}/get-recommendation-products`, {
        method: "POST",
        headers: { origin: "http://localhost:3000" },
      });
  });

  afterAll(() => server?.close());

  it("counts on its own bucket, keyed by the account", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(r.incr).toHaveBeenCalledWith("ratelimit:recommendation-read:user-user-1");
  });

  it("refuses past sixty with its own words", async () => {
    r.incr.mockResolvedValue(ALLOWANCE + 1);
    const res = await call();
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.message).toMatch(/Too many recommendation requests/);
    expect(body.message).not.toMatch(/payment|chat reads|order page loads/);
  });

  it("lets exactly sixty through and refuses the sixty-first", async () => {
    const hits = new Map<string, number>();
    r.incr.mockImplementation(async (key: string) => {
      const next = (hits.get(key) ?? 0) + 1;
      hits.set(key, next);
      return next;
    });
    for (let i = 1; i <= ALLOWANCE; i += 1) {
      expect((await call()).status).toBe(200);
    }
    expect((await call()).status).toBe(429);
  });
});

describe("the admin chat read", () => {
  let server: any;
  let call: () => Promise<Response>;

  beforeAll(async () => {
    const router = require("../../apps/admin-service/src/routes/admin.routes").default;
    const started = await serve(router);
    server = started.server;
    const base = started.base;
    call = () =>
      fetch(`${base}/chats/64b7f0f0f0f0f0f0f0f0f0f0/messages`, {
        headers: { origin: "http://localhost:3000" },
      });
  });

  afterAll(() => server?.close());

  it("counts on its own bucket, keyed by the account", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(r.incr).toHaveBeenCalledWith("ratelimit:admin-chat-read:user-user-1");
  });

  it("refuses past sixty with its own words", async () => {
    r.incr.mockResolvedValue(ALLOWANCE + 1);
    const res = await call();
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.message).toMatch(/Too many chat reads/);
  });
});

// The commission-rate read writes nothing, so it has no origin check; what it
// needed was a ceiling. Its own bucket, keyed on the account: the admin card asks
// once when it loads, and a loop is the caller this bounds.
describe("the commission-rate read", () => {
  let server: any;
  let call: () => Promise<Response>;

  beforeAll(async () => {
    const router = require("../../apps/admin-service/src/routes/admin.routes").default;
    const started = await serve(router);
    server = started.server;
    const base = started.base;
    call = () => fetch(`${base}/platform-fee-rate`);
  });

  afterAll(() => server?.close());

  it("counts on its own bucket, keyed by the account", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(r.incr).toHaveBeenCalledWith("ratelimit:admin-rate-read:user-user-1");
  });

  it("refuses past sixty with its own words", async () => {
    r.incr.mockResolvedValue(ALLOWANCE + 1);
    const res = await call();
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.message).toMatch(/Too many rate reads/);
  });
});

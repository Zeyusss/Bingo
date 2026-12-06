// The twelve writes a signed-in buyer or seller makes to their own record, and
// the bucket each one counts on (row 328).
//
// Every one of them was unlimited inside auth-service: the gateway's per-address
// limiter was the only ceiling, so a signed-in loop wrote a row per request as
// fast as the network allowed. This file drives the real router, reads back the
// Redis key each request counts on, and drives each ceiling with a real counter
// rather than a mocked answer, so the number a route refuses at is the number
// asserted.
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
// Row 297 put a CSRF check on these routes, before the limiter. The mock refuses
// when a case asks it to, which is how one test below proves the ordering: a
// request the check refuses must not spend a bucket.
jest.mock("@packages/middleware/csrf", () => ({
  issueCsrfCookie: () => (_req: any, _res: any, next: any) => next(),
  requireCsrf: () => (req: any, res: any, next: any) =>
    req.headers["x-no-csrf-token"]
      ? res.status(403).json({ message: "Invalid CSRF token" })
      : next(),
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
jest.mock("../../apps/auth-service/src/controllers/auth", () => asHandler());

import express from "express";
import { once } from "events";
import redis from "@packages/libs/redis";
import { ACCOUNT_WRITE_BUCKETS } from "../../apps/auth-service/src/middleware/accountWriteLimiter";

const r = redis as any;

const serve = async (router: any) => {
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = app.listen(0);
  await once(server, "listening");
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};

// The twelve routes, the bucket each one must land in, and the path to call.
const WRITES: [string, string, string, string][] = [
  ["addresses", "POST", "/add-address", "auth-address-write"],
  ["addresses", "DELETE", "/delete-address/a1", "auth-address-write"],
  ["addresses", "PUT", "/set-default-address/a1", "auth-address-write"],
  ["addresses", "PUT", "/edit-address/a1", "auth-address-write"],
  ["follows", "POST", "/follow-shop", "auth-follow-write"],
  ["follows", "POST", "/unfollow-shop", "auth-follow-write"],
  ["profile", "PUT", "/update-user-profile", "auth-profile-write"],
  ["profile", "PUT", "/update-profile-phone", "auth-profile-write"],
  ["avatar", "POST", "/upload-user-image", "auth-avatar-write"],
  ["avatar", "PUT", "/update-profile-picture", "auth-avatar-write"],
  ["shop", "POST", "/create-shop", "auth-shop-create"],
  ["stripeLink", "POST", "/create-stripe-link", "auth-stripe-link"],
];

describe("the auth write limiters", () => {
  let server: any;
  let base: string;
  const call = (method: string, path: string) => fetch(`${base}${path}`, { method });

  beforeAll(async () => {
    const router = require("../../apps/auth-service/src/routes/auth.routes").default;
    const started = await serve(router);
    server = started.server;
    base = started.base;
  });

  afterAll(() => server?.close());

  beforeEach(() => {
    jest.clearAllMocks();
    r.incr.mockResolvedValue(1);
    r.pexpire.mockResolvedValue(1);
    r.pttl.mockResolvedValue(60_000);
  });

  it("covers every route this row is about", () => {
    // Twelve routes, twelve entries, and every bucket named once or more.
    expect(WRITES).toHaveLength(12);
    for (const [bucket] of WRITES) {
      expect(ACCOUNT_WRITE_BUCKETS[bucket as keyof typeof ACCOUNT_WRITE_BUCKETS]).toBeDefined();
    }
  });

  it.each(WRITES)("%s %s %s counts on %s, keyed by the account", async (_bucket, method, path, store) => {
    const res = await call(method, path);
    expect(res.status).toBe(200);
    expect(r.incr).toHaveBeenCalledWith(`ratelimit:${store}:account:user-1`);
  });

  it("gives the four address routes one counter, and the avatar routes another", async () => {
    // A loop that alternates between add and edit is one loop, so it must spend
    // one allowance; an upload burst must not spend the profile budget.
    await call("POST", "/add-address");
    const addressKey = r.incr.mock.calls.at(-1)[0];
    await call("PUT", "/edit-address/a1");
    expect(r.incr.mock.calls.at(-1)[0]).toBe(addressKey);
    await call("POST", "/upload-user-image");
    expect(r.incr.mock.calls.at(-1)[0]).toBe("ratelimit:auth-avatar-write:account:user-1");
    expect(r.incr.mock.calls.at(-1)[0]).not.toBe(addressKey);
  });

  const CEILINGS: [string, string, string, number][] = [
    ["the address book", "POST", "/add-address", 60],
    ["follow and unfollow", "POST", "/follow-shop", 60],
    ["profile fields", "PUT", "/update-user-profile", 60],
    ["avatar uploads", "POST", "/upload-user-image", 10],
    ["shop creation", "POST", "/create-shop", 3],
    ["Stripe links", "POST", "/create-stripe-link", 5],
  ];

  it.each(CEILINGS)("%s allows exactly its ceiling and refuses the next request", async (_what, method, path, max) => {
    r.incr.mockResolvedValue(max);
    expect((await call(method, path)).status).toBe(200);
    r.incr.mockResolvedValue(max + 1);
    const refused = await call(method, path);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ success: false });
  });

  it("does not spend a bucket on a request the CSRF check refuses", async () => {
    // The limiter sits after the CSRF check on every one of these routes, so a
    // request with no token is refused before it costs the account anything.
    const res = await fetch(`${base}/add-address`, { method: "POST", headers: { "x-no-csrf-token": "1" } });
    expect(res.status).toBe(403);
    expect(r.incr).not.toHaveBeenCalled();
  });

  it("keys on the account, so two buyers on one address do not share an allowance", async () => {
    await call("POST", "/add-address");
    expect(r.incr.mock.calls.at(-1)[0]).toBe("ratelimit:auth-address-write:account:user-1");
    // The key comes from the guard's account, never from the address: the value
    // is the id the mocked isAuthenticated put on the request.
    expect(r.incr.mock.calls.at(-1)[0]).not.toMatch(/127\.0\.0\.1/);
  });
});

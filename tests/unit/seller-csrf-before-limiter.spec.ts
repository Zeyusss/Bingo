// The seller's CSRF check sits before the limiter, not after it.
//
// The limiter's key is the seller account (`sellerPayoutKey` reads `req.seller.id`), and a
// cross-site forged request never carries a valid token - it does not have to. While the
// limiter ran first, every forged attempt spent a slot of the victim's own allowance before
// the CSRF refusal, so a page the seller merely visited could lock them out of their
// withdrawals by firing requests that were always going to be refused. The key being the
// account is what made it land on the victim rather than on the attacker.
//
// So the case is behavioural and the assertion is the bucket: a request with a bad token must
// be refused *without* moving the count, and a good request after it must still be allowed.
// A stack-order assertion alone would pass on a chain that reorders the middlewares without
// changing what the refusal costs, and the cost is the defect.
//
// The CSRF module is doubled rather than driven: its own behaviour is pinned by
// tests/unit/csrf-*.spec.ts, and what this file needs is a check that answers differently
// from the auth layer so the order is observable at all.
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
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/closed-account-order-reads", () => ({
  __esModule: true,
  allowClosedAccountOrderReads: (_req: any, _res: any, next: any) => next(),
}));

// The session layer, refusing the way the app refuses: at the middleware, before anything
// downstream runs. `x-test-no-session` is the only way in, so a case that forgets to send a
// session cannot silently pass by reaching the handler.
const session = (req: any, res: any, next: any) => {
  if (req.headers["x-test-no-session"]) {
    res.status(401).json({ status: "error", code: "SESSION_MISSING", message: "Not signed in" });
    return;
  }
  req.user = { id: "user-1" };
  next();
};
jest.mock("@packages/middleware/isAuthenticated", () => ({ __esModule: true, default: session }));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({ __esModule: true, default: session }));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  __esModule: true,
  isAdmin: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
  isSeller: (req: any, res: any, next: any) => {
    if (req.headers["x-test-no-seller"]) {
      res.status(403).json({ status: "error", message: "You are not a seller" });
      return;
    }
    req.seller = { id: "seller-1" };
    next();
  },
}));
jest.mock("@packages/middleware/requireRecentReauth", () => ({
  __esModule: true,
  requireRecentReauth: () => (_req: any, _res: any, next: any) => next(),
  // The delivery route registers the guard through its sentence-taking form; this file measures
  // the order of the CSRF check and the limiter, so the guard passes on both shapes.
  requireRecentReauthSaying: () => (_req: any, _res: any, next: any) => next(),
}));
// The CSRF check as a distinguishable refusal: the real one reads only cookies, so doubling
// it changes nothing about the order this file measures.
jest.mock("@packages/middleware/csrf", () => ({
  __esModule: true,
  requireCsrf: () => (req: any, res: any, next: any) => {
    if (req.headers["x-test-bad-csrf"]) {
      res.status(403).json({ status: "error", code: "CSRF_FAILED", message: "Missing or invalid CSRF token." });
      return;
    }
    next();
  },
}));
jest.mock("../../apps/order-service/src/controllers/order", () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
});

import express from "express";
import { once } from "events";
import redis from "@packages/libs/redis";

const r = redis as any;

// Every seller write route that carries both a limiter and the seller CSRF check. Named
// rather than discovered, so a route added later without this order is a gap a reader can
// see against this list instead of one this file quietly does not cover.
// `netBucket` marks the routes that count the address in front of the guards, by design:
// the close-cash door bounds unauthenticated load before anyone is authenticated, so its
// network bucket moves on every request including a forged one. What must not move on a
// forged request is the ACCOUNT-keyed count, which is the one a forged page can exhaust.
const routes = [
  { method: "POST", path: "/order/seller/payout-destinations", netBucket: false },
  { method: "DELETE", path: "/order/seller/payout-destinations/dest-1", netBucket: false },
  { method: "POST", path: "/order/seller/withdrawals", netBucket: false },
  { method: "POST", path: "/order/seller/withdrawals/w-1/cancel", netBucket: false },
  { method: "PUT", path: "/order/update-status/order-1", netBucket: false },
  { method: "POST", path: "/order/seller/help-requests/h-1/answer", netBucket: true },
  { method: "POST", path: "/order/seller/close-uncollected-cod/order-1", netBucket: true },
] as const;

// The keys a forged request must never move: the account. The address bucket is allowed to
// count it, and on a route with no network bucket nothing at all may.
const accountKeys = () =>
  r.incr.mock.calls.map((call: any[]) => String(call[0])).filter((key: string) => !key.includes("ip-"));

let server: any;
let base = "";

beforeAll(async () => {
  const router = require("../../apps/order-service/src/routes/order.routes").default;
  const app = express();
  app.use(express.json());
  app.use("/order", router);
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(() => server?.close());

beforeEach(() => {
  jest.clearAllMocks();
  r.incr.mockResolvedValue(1);
  r.pexpire.mockResolvedValue(1);
  r.pttl.mockResolvedValue(60_000);
});

const call = (route: { method: string; path: string }, headers: Record<string, string> = {}) =>
  fetch(`${base}${route.path}`, { method: route.method, headers });

describe.each(routes)("$method $path", (route) => {
  it("refuses a forged request without spending the seller's allowance", async () => {
    const res = await call(route, { "x-test-bad-csrf": "1" });

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("CSRF_FAILED");
    // The defect: an account-keyed limiter before the CSRF check increments the victim's
    // bucket for a request that was never going to be accepted. The address bucket is
    // exempt where a route carries one in front of the guards.
    expect(accountKeys()).toEqual([]);
    if (!route.netBucket) expect(r.incr).not.toHaveBeenCalled();
  });

  it("still lets the seller through after forged attempts on the same bucket", async () => {
    // The seller's outcome, not the counter's: a run of forged requests, then a real one.
    for (let i = 0; i < 12; i += 1) {
      await call(route, { "x-test-bad-csrf": "1" });
    }

    const good = await call(route);

    expect(good.status).toBe(200);
    // One account-keyed count, for the real request. The address bucket, where a route has
    // one, counts every attempt including the forged ones - that is what it is for.
    expect(accountKeys()).toHaveLength(1);
    if (!route.netBucket) expect(r.incr).toHaveBeenCalledTimes(1);
  });

  it("counts the seller's own request on the account, not on the address", async () => {
    await call(route);

    // Two of these routes key on the seller profile and the status route keys on the user
    // account, so the assertion is "an account, never the address" rather than one shape:
    // the IP branch of the key function is what a request reaching it too early falls to.
    const keys = r.incr.mock.calls.map((call: any[]) => String(call[0]));
    const account = keys.filter((key: string) => !key.includes("ip-"));
    expect(account).toHaveLength(1);
    expect(account[0]).toMatch(/^ratelimit:[a-z-]+:(seller-seller-1|user-user-1)$/);
  });

  it("refuses a caller who is not a seller before anything is counted", async () => {
    const res = await call(route, { "x-test-no-seller": "1" });

    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe("You are not a seller");
    // One network count is correct where the route has that bucket; the account count is not.
    expect(accountKeys()).toEqual([]);
  });
});

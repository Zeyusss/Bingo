// The admin and buyer CSRF checks sit before the limiter that counts the account, not after.
//
// This is the same defect the seller mount was fixed for on 2026-12-12, on the twenty-nine
// routes in order.routes.ts that carry a limiter and a CSRF guard: the limiter's key is an
// account, and a cross-site forged request never carries a valid token - it does not have to.
// While the limiter ran first, every forged attempt spent a slot of the victim's own allowance
// before the refusal, so a page the account holder merely visited could fire requests that
// were always going to be refused and still empty the bucket.
//
// Why the admin half matters more than the seller half did: the bucket is keyed on the admin
// account, an admin is one person, and an admin is the only person who can settle a case - so
// burning it locks the money console for the person who works it. The buyer bucket costs a sale.
//
// The assertions are the cost and the key, not the stack order. A stack-order assertion passes
// on a chain that reorders the middlewares without changing what the refusal costs, and a
// key-shape assertion passes while the IP fallback is live - both key functions carry one that
// is unreachable today and becomes reachable the moment a limiter moves ahead of the auth step.
//
// The CSRF module and the controllers are doubled: what this file needs is a check that answers
// differently from the auth layer so the order is observable at all.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: jest.fn().mockResolvedValue(1),
    pexpire: jest.fn().mockResolvedValue(1),
    pttl: jest.fn().mockResolvedValue(60_000),
    decr: jest.fn().mockResolvedValue(0),
    del: jest.fn().mockResolvedValue(1),
    // The money routes ask for the step-up marker this session wrote when a code was entered.
    // It is recent, so these cases measure the ordering they are about and not that guard.
    get: jest.fn(async (key: string) =>
      String(key).startsWith("recent-admin-mfa:") ? new Date().toISOString() : null,
    ),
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

const session = (req: any, res: any, next: any) => {
  if (req.headers["x-test-no-session"]) {
    res.status(401).json({ status: "error", code: "SESSION_MISSING", message: "Not signed in" });
    return;
  }
  req.user = { id: "user-1", role: "admin" };
  req.admin = { id: "admin-1" };
  next();
};
jest.mock("@packages/middleware/isAuthenticated", () => ({ __esModule: true, default: session }));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({ __esModule: true, default: session }));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  __esModule: true,
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isAdminOrSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
  isUser: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/requireRecentReauth", () => ({
  __esModule: true,
  requireRecentReauth: () => (_req: any, _res: any, next: any) => next(),
  // The delivery route registers the guard through its sentence-taking form, so both shapes
  // have to answer or the router cannot mount. This file measures the CSRF check's cost.
  requireRecentReauthSaying: () => (_req: any, _res: any, next: any) => next(),
}));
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
import cookieParser from "cookie-parser";
import { once } from "events";
import redis from "@packages/libs/redis";
import { sessionFor } from "../helpers/csrf-session";

const r = redis as any;

// Every admin and buyer route in order.routes.ts that carries both a limiter and a CSRF guard,
// named rather than discovered: a route added later without this order is a gap a reader can
// see against this list instead of one this file quietly does not cover.
// `netBucket` marks the routes that count the address in front of the guards, by design: they
// bound unauthenticated load before anyone is authenticated, so their network bucket moves on
// every request including a forged or sessionless one. What must not move on a forged request is
// the ACCOUNT-keyed count, which is the one a forged page can exhaust.
const routes = [
  { method: "POST", path: "/order/api/admin-cancel-order/order-1" },
  { method: "POST", path: "/order/api/admin-cash-remitted/order-1" },
  { method: "POST", path: "/order/api/admin-clear-reconciliation/order-1" },
  { method: "POST", path: "/order/api/admin-close-lost-chargeback/order-1" },
  { method: "POST", path: "/order/api/admin-close-uncollected-cod/order-1", netBucket: true },
  { method: "POST", path: "/order/api/admin-reconciliation-work-items/w-1/decide", netBucket: true },
  { method: "POST", path: "/order/api/admin-reconciliation-work-items/w-1/take", netBucket: true },
  { method: "POST", path: "/order/api/admin-resend-confirmation/order-1" },
  { method: "POST", path: "/order/api/admin-settle-refund/order-1" },
  { method: "POST", path: "/order/api/admin/seller-withdrawals/w-1/decide" },
  { method: "POST", path: "/order/api/cases" },
  { method: "POST", path: "/order/api/cases/case-1/admin-request" },
  { method: "POST", path: "/order/api/cases/case-1/clear-unattributed" },
  { method: "POST", path: "/order/api/cases/case-1/decision" },
  { method: "POST", path: "/order/api/cases/case-1/reassign" },
  { method: "POST", path: "/order/api/cases/case-1/reopen" },
  { method: "POST", path: "/order/api/cases/case-1/settle-refund" },
  { method: "POST", path: "/order/api/cases/photos" },
  { method: "POST", path: "/order/api/confirm-cod-order" },
  { method: "POST", path: "/order/api/confirm-delivery/order-1" },
  { method: "POST", path: "/order/api/create-payment-intent" },
  { method: "POST", path: "/order/api/create-payment-session" },
  { method: "POST", path: "/order/api/dispute-delivery/order-1" },
  { method: "POST", path: "/order/api/help-request" },
  { method: "POST", path: "/order/api/resolve-delivery-dispute/order-1" },
  { method: "POST", path: "/order/api/verify-payment-session" },
  { method: "PUT", path: "/order/api/admin-update-status/order-1" },
  { method: "PUT", path: "/order/api/cancel-order/order-1" },
  { method: "PUT", path: "/order/api/verify-coupon" },
] as const;

// The keys a forged request must never move: the account. The address is a different bucket and
// is allowed to count it; on these routes nothing at all may move on a forged request, because
// the limiter now sits behind the CSRF refusal.
const accountKeys = () =>
  r.incr.mock.calls.map((call: any[]) => String(call[0])).filter((key: string) => !key.includes("ip-"));

let server: any;
let base = "";

beforeAll(async () => {
  const router = require("../../apps/order-service/src/routes/order.routes").default;
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/order/api", router);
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

// A signed-in admin browser: the money guard on six of these routes is keyed on this browser's
// refresh session, and a request without one is refused before it reaches anything this file
// measures. The CSRF guard here is doubled on a header, so only the cookie is needed.
const adminSession = sessionFor("admin");

const call = (route: { method: string; path: string }, headers: Record<string, string> = {}) =>
  fetch(`${base}${route.path}`, {
    method: route.method,
    headers: { cookie: adminSession.cookie, ...headers },
  });

describe.each(routes)("$method $path", (route) => {
  it("refuses a forged request without spending the account's allowance", async () => {
    const res = await call(route, { "x-test-bad-csrf": "1" });

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("CSRF_FAILED");
    // The defect: an account-keyed limiter before the CSRF check increments the victim's bucket
    // for a request that was never going to be accepted.
    expect(accountKeys()).toEqual([]);
    if (!(route as any).netBucket) expect(r.incr).not.toHaveBeenCalled();
  });

  it("still lets the account through after forged attempts on the same bucket", async () => {
    for (let i = 0; i < 12; i += 1) {
      await call(route, { "x-test-bad-csrf": "1" });
    }

    const good = await call(route);

    expect(good.status).toBe(200);
    // One count, for the real request. Twelve forged attempts cost the account nothing.
    expect(accountKeys()).toHaveLength(1);
    if (!(route as any).netBucket) expect(r.incr).toHaveBeenCalledTimes(1);
  });

  it("counts the account's own request on the account, never on the address", async () => {
    await call(route);

    // "An account, never the address" rather than one key shape: the IP branch of the key
    // function is what a request reaching the limiter too early falls to, and it would pass a
    // shape assertion while every caller behind one NAT shared a bucket.
    const keys = r.incr.mock.calls.map((call: any[]) => String(call[0]));
    const account = keys.filter((key: string) => !key.includes("ip-"));
    expect(account).toHaveLength(1);
    // A network bucket in front of the guards is allowed its address count; what is not allowed
    // is the account-keyed limiter falling to the address.
    if (!(route as any).netBucket) expect(keys.some((key: string) => key.includes("ip-"))).toBe(false);
  });

  it("refuses a caller with no session before anything is counted", async () => {
    const res = await call(route, { "x-test-no-session": "1" });

    expect(res.status).toBe(401);
    expect(accountKeys()).toEqual([]);
    if (!(route as any).netBucket) expect(r.incr).not.toHaveBeenCalled();
  });
});

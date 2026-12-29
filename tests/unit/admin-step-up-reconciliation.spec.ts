// The reconciliation writes need a code, and the seller's own door still does not.
//
// Three arms, and the third is the one that stops a future fix from breaking a working path:
//   1. a password-only admin session is refused on every route this cut gates;
//   2. an admin session that proved the factor but entered no recent code is refused too;
//   3. a seller closing their own uncollected-COD order still reaches the handler.
//
// Arm 3 exists because both doors end in the same controller. An edit that matched on the handler
// name put an admin step-up on the seller route during this cut, which would have refused a
// seller their own action; this arm fails the moment that happens again.
//
// The router, isAdmin, the CSRF guard, the per-account limiter and requireRecentAdminMfa are the
// real ones. Only the session layer (the input these cases vary), Redis (the marker) and the
// handlers are doubled.
const mockHandlerCalls: string[] = [];
const mockStepUpMarkers = new Map<string, string>();

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: jest.fn(async () => 1),
    pexpire: jest.fn(async () => 1),
    pttl: jest.fn(async () => 60_000),
    decr: jest.fn(async () => 0),
    del: jest.fn(async (...keys: any[]) => keys.flat().length),
    get: jest.fn(async (key: string) => mockStepUpMarkers.get(String(key)) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      mockStepUpMarkers.set(String(key), String(value));
      return "OK";
    }),
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
// The seller's password re-entry on the money routes is not this file's subject - the admin
// step-up is - so both of the guard's shapes pass here and every case reaches the refusal it was
// written for. Its own refusal is proven on the real seller routes in
// seller-delivery-reauth-route.spec.ts and seller-uncollected-cod-reauth-route.spec.ts.
jest.mock("@packages/middleware/requireRecentReauth", () => ({
  __esModule: true,
  requireRecentReauth: () => (_req: any, _res: any, next: any) => next(),
  requireRecentReauthSaying: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/closed-account-order-reads", () => ({
  __esModule: true,
  allowClosedAccountOrderReads: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    if (req.headers["x-test-role"] === "seller") {
      req.role = "seller";
      req.seller = { id: "seller-1", role: "seller" };
      req.user = { id: "seller-1", role: "seller" };
    } else {
      req.role = "admin";
      req.admin = { id: "admin-1", role: "admin" };
      req.user = { id: "admin-1", role: "admin" };
    }
    return next();
  },
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    if (req.headers["x-test-role"] === "seller") {
      req.role = "seller";
      req.seller = { id: "seller-1", role: "seller" };
      req.user = { id: "seller-1", role: "seller" };
      return next();
    }
    req.role = "admin";
    req.admin = { id: "admin-1", role: "admin" };
    req.user = { id: "admin-1", role: "admin" };
    // The admin session proved a code unless the case says it did not.
    if (req.headers["x-test-methods"] !== "none") {
      req.authMethods = { "admin-1": ["pwd", "totp"] };
    }
    return next();
  },
}));
jest.mock("../../apps/order-service/src/controllers/order", () => {
  const handler = (req: any, res: any) => {
    mockHandlerCalls.push(`${req.method} ${req.originalUrl}`);
    res.status(200).json({ ok: true });
  };
  return new Proxy({}, { get: () => handler });
});

import express from "express";
import cookieParser from "cookie-parser";
import { once } from "events";
import router from "../../apps/order-service/src/routes/order.routes";
import { sessionFor } from "../helpers/csrf-session";

// The admin writes this cut gates. Named rather than discovered: a route added later without the
// guard is a gap a reader can see against this list.
const gated: { method: "POST" | "PUT"; path: string; what: string }[] = [
  { method: "POST", path: "/order/api/admin-cash-remitted/order-1", what: "the cash remittance" },
  { method: "POST", path: "/order/api/admin-clear-reconciliation/order-1", what: "the reconciliation clear" },
  { method: "POST", path: "/order/api/admin-close-lost-chargeback/order-1", what: "the lost-chargeback close" },
  { method: "POST", path: "/order/api/admin-close-uncollected-cod/order-1", what: "the uncollected-COD close" },
  { method: "PUT", path: "/order/api/admin-update-status/order-1", what: "the delivery status change" },
  { method: "POST", path: "/order/api/resolve-delivery-dispute/order-1", what: "the dispute resolution" },
  { method: "POST", path: "/order/api/admin/seller-withdrawals/w-1/verify-account", what: "the payout destination check" },
  { method: "POST", path: "/order/api/admin-cancel-order/order-1", what: "the order cancellation" },
  { method: "POST", path: "/order/api/admin-reconciliation-work-items/w-1/decide", what: "the reconciliation decision" },
];

const admin = sessionFor("admin");
const seller = sessionFor("seller");

let server: any;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/order/api", router);
  app.use((error: any, _req: any, res: any, _next: any) =>
    res.status(error?.statusCode ?? 500).json({ message: error?.message, code: error?.code }),
  );
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(() => server?.close());

beforeEach(() => {
  jest.clearAllMocks();
  mockHandlerCalls.length = 0;
  mockStepUpMarkers.clear();
});

const call = (
  method: string,
  path: string,
  session: { headers: Record<string, string> },
  headers: Record<string, string> = {},
) =>
  fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...session.headers, ...headers },
    body: method === "GET" ? undefined : "{}",
  });

describe.each(gated)("$what ($method $path)", ({ method, path }) => {
  it("refuses a password-only admin session, and never calls the handler", async () => {
    const res = await call(method, path, admin, { "x-test-methods": "none" });
    const body: any = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe("MFA_REQUIRED");
    expect(mockHandlerCalls).toEqual([]);
  });

  it("refuses a session that proved the factor but entered no recent code", async () => {
    const res = await call(method, path, admin);
    const body: any = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe("REAUTH_REQUIRED");
    expect(mockHandlerCalls).toEqual([]);
  });

  it("lets the same request through once a code was entered inside the window", async () => {
    mockStepUpMarkers.set(
      "recent-admin-mfa:admin:admin-1:admin-1-jti",
      new Date().toISOString(),
    );

    const res = await call(method, path, admin);

    expect(res.status).toBe(200);
    expect(mockHandlerCalls).toHaveLength(1);
  });
});

// The arm that keeps a working path working. The seller's door and the admin's end in the same
// controller, so an edit that matches on the handler name lands the admin guard on the seller.
// A seller has no admin second factor and no admin step-up marker; if this ever answers 401 or
// 403, a seller has lost their own action.
it("still lets a seller close their own uncollected-COD order, with no admin code", async () => {
  const res = await call(
    "POST",
    "/order/api/seller/close-uncollected-cod/order-1",
    seller,
    { "x-test-role": "seller" },
  );

  expect(res.status).toBe(200);
  expect(mockHandlerCalls).toEqual(["POST /order/api/seller/close-uncollected-cod/order-1"]);
});

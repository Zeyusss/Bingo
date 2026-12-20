// The admin second factor, refused on a real money route.
//
// tests/unit/admin-mfa-guard.spec.ts drives the real isAdmin over a mount the spec invents, and
// tests/unit/admin-step-up-guard.spec.ts does the same for requireRecentAdminMfa. Neither proves
// that a registered money route refuses a password-only session: both would stay green if the
// guard were dropped from order.routes.ts.
//
// So this file mounts the real order router with the real isAdmin, the real CSRF guard, the real
// limiter and the real step-up guard, and sends the three states a session can be in. The
// handlers are doubled, and what is asserted about them is that they were never called.
//
// Both refusals here are the ones this cut adds. On the base commit neither exists: the same
// password-only session reached the handler and answered 200, which is what makes these cases
// able to fail.
// The step-up markers, kept where the cases can clear them between each other: one case writing
// a recent marker must not make the next case's refusal pass.
const mockStepUpMarkers = new Map<string, string>();
jest.mock("@packages/libs/redis", () => {
  const store = mockStepUpMarkers;
  return {
    __esModule: true,
    default: {
      incr: jest.fn(async () => 1),
      pexpire: jest.fn(async () => 1),
      pttl: jest.fn(async () => 60_000),
      decr: jest.fn(async () => 0),
      del: jest.fn(async (...keys: any[]) => keys.flat().length),
      // The step-up marker: null until a case writes one, which is the state a session that has
      // not entered a code is in.
      get: jest.fn(async (key: string) => store.get(String(key)) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        store.set(String(key), String(value));
        return "OK";
      }),
    },
  };
});
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/closed-account-order-reads", () => ({
  __esModule: true,
  allowClosedAccountOrderReads: (_req: any, _res: any, next: any) => next(),
}));
// The session layer is doubled for one reason: it is the only thing that can hand the route an
// admin identity, and the identity is the input these cases vary. `x-test-methods: none` is a
// session minted by a password; `x-test-methods: totp` is one that proved the factor. Nothing
// else about the session is faked - the cookie is a real signed refresh token.
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.role = "admin";
    req.user = { id: "admin-1", role: "admin" };
    req.admin = { id: "admin-1", role: "admin" };
    if (req.headers["x-test-methods"] === "totp") {
      req.authMethods = { "admin-1": ["pwd", "totp"] };
    }
    return next();
  },
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => next(),
}));

const mockHandlerCalls: string[] = [];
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
import redis from "@packages/libs/redis";
import { sessionFor } from "../helpers/csrf-session";

const r = redis as any;
const admin = sessionFor("admin");

// One route per family: a case decision (a refund the case decides), a withdrawal decision (a
// payout), and the hand-payout record. All three carry the second-factor guard on the route
// itself, which is what `check-route-guards.js` enforces and what these cases exercise.
const routes = [
  { path: "/order/api/cases/case-1/decision", what: "a case decision" },
  { path: "/order/api/admin/seller-withdrawals/w-1/decide", what: "a withdrawal decision" },
  { path: "/order/api/admin-settle-refund/order-1", what: "a hand-payout record" },
];

let server: any;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/order/api", router);
  // The service's error handler, so a refusal arrives as the JSON the client reads rather than
  // express's HTML page.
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

const call = (path: string, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: "POST",
    // The session cookie and its CSRF token come from the helper, so the CSRF guard sees the
    // pair a browser sends; `headers` overrides only what a case varies.
    headers: { "content-type": "application/json", ...admin.headers, ...headers },
    body: "{}",
  });

describe.each(routes)("$what ($path)", ({ path }) => {
  it("refuses a password-only admin session with 403 MFA_REQUIRED, before the handler", async () => {
    const res = await call(path, { "x-test-methods": "none" });
    const body: any = await res.json();

    // 403 with its own code, not 401: the session is valid and the caller is an admin, so the
    // client's answer is the sign-in screen rather than a refresh that would mint the same
    // password-only token again.
    expect(res.status).toBe(403);
    expect(body.code).toBe("MFA_REQUIRED");
    expect(body.message).toContain("Confirm a code from your authenticator app");
    // The handler never ran: this is a refusal of the action, not a refusal after it.
    expect(mockHandlerCalls).toEqual([]);
    // And nothing was counted against the account: the guard is in front of the limiter.
    expect(r.incr).not.toHaveBeenCalled();
  });

  it("refuses a session with the factor but no recent code with 403 REAUTH_REQUIRED", async () => {
    const res = await call(path, { "x-test-methods": "totp" });
    const body: any = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe("REAUTH_REQUIRED");
    expect(mockHandlerCalls).toEqual([]);
  });

  it("lets a session that entered a code within the window through", async () => {
    await (redis as any).set(
      "recent-admin-mfa:admin:admin-1:admin-1-jti",
      new Date().toISOString(),
      "EX",
      900,
    );

    const res = await call(path, { "x-test-methods": "totp" });

    // The two refusals above are the gate, not a wall: the same request with the code entered
    // reaches the handler.
    expect(res.status).toBe(200);
    expect(mockHandlerCalls).toHaveLength(1);
  });
});

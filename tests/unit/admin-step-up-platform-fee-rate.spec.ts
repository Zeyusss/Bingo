// The commission rate, refused on the route that changes it.
//
// `PATCH /platform-fee-rate` moves the multiplier every future payout is computed from, for
// every seller, in one call. It carried isAuthenticatedFresh, isAdmin, the CSRF guard and the
// write limiter and no step-up, so a stolen password-only admin session could change it. This
// mounts the real admin router with the real guards and sends the three states a session can
// be in, so the assertion is the refusal the operator sees rather than the middleware list.
//
// What a middleware list cannot say: `check-route-guards` reads registrations, and this route
// was registered before and after. A list that names the guard would stay green with the guard
// wired in the wrong order, dropped behind a handler, or answered by a controller that had
// already written. Only a request can tell the difference, which is why the arms here are
// requests and the handler is doubled to record that it was not reached.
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
    // The step-up marker: null until a case writes one, which is the state of a session that
    // proved the factor at sign-in and has entered no code since.
    get: jest.fn(async (key: string) => mockStepUpMarkers.get(String(key)) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      mockStepUpMarkers.set(String(key), String(value));
      return "OK";
    }),
  },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => new Proxy({}, { get: () => jest.fn(async () => null) }) }),
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/require-browser-origin", () => ({
  __esModule: true,
  requireBrowserOrigin: (_req: any, _res: any, next: any) => next(),
}));
// The session layer is doubled for one reason: it is the only thing that can hand the route an
// admin identity, and the identity is the input these cases vary. `x-test-methods: none` is a
// session minted by a password; anything else is one that proved the factor at sign-in.
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.role = "admin";
    req.admin = { id: "admin-1", role: "admin" };
    req.user = { id: "admin-1", role: "admin" };
    if (req.headers["x-test-methods"] !== "none") {
      req.authMethods = { "admin-1": ["pwd", "totp"] };
    }
    return next();
  },
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.role = "admin";
    req.user = { id: "admin-1", role: "admin" };
    return next();
  },
}));
jest.mock("../../apps/admin-service/src/controllers/admin", () => {
  const handler = (req: any, res: any) => {
    mockHandlerCalls.push(`${req.method} ${req.originalUrl}`);
    res.status(200).json({ ok: true });
  };
  return new Proxy({}, { get: () => handler });
});

import express from "express";
import cookieParser from "cookie-parser";
import { once } from "events";
import router from "../../apps/admin-service/src/routes/admin.routes";
import { sessionFor } from "../helpers/csrf-session";

const path = "/admin/api/platform-fee-rate";
const admin = sessionFor("admin");
let server: any;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/admin/api", router);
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

// A real request with a real body: the route refuses on the guard, and a body the controller
// would accept is what makes the refusal the guard's rather than the validator's.
const call = (headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...admin.headers, ...headers },
    body: JSON.stringify({ rate: 0.1 }),
  });

describe("changing the platform fee rate", () => {
  it("refuses a password-only admin session, and never calls the handler", async () => {
    const res = await call({ "x-test-methods": "none" });
    const body: any = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe("MFA_REQUIRED");
    expect(mockHandlerCalls).toEqual([]);
  });

  it("refuses a session that proved the factor but entered no recent code", async () => {
    const res = await call();
    const body: any = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe("REAUTH_REQUIRED");
    expect(mockHandlerCalls).toEqual([]);
  });

  // The admission arm, and the reason it is not optional: every case above proves a refusal,
  // and a guard wired with an inverted condition or a marker that can never match would pass
  // all of them while making the rate impossible to change at all.
  it("admits an admin session that entered a code inside the window", async () => {
    mockStepUpMarkers.set("recent-admin-mfa:admin:admin-1:admin-1-jti", new Date().toISOString());

    const res = await call();

    expect(res.status).toBe(200);
    expect(mockHandlerCalls).toEqual(["PATCH /admin/api/platform-fee-rate"]);
  });
});

// The two admin-service routes that mint an admin, driven through the real router.
//
// `add-new-admin` and `promote-to-admin` create another account that can move money. They were
// not stepped up: a password-only admin could mint one and complete the factor on it, which would
// make every guard on the money routes a longer path rather than a closed one. `check-route-guards`
// is green on them and was green before, because registration is not refusal.
//
// The router, isAdmin, the CSRF guard and requireRecentAdminMfa are the real ones. The session
// layer is doubled (it is the input these cases vary) and the controllers are doubled, so the
// assertion is that the handler was never reached. There is no "lets it through" arm here: that
// would run the real controller against a database, and it is covered for the order routes in
// admin-step-up-reconciliation.spec.ts.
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

const routes = [
  { path: "/admin/api/add-new-admin", what: "minting an admin" },
  { path: "/admin/api/sellers/seller-1/promote-to-admin", what: "promoting a seller to admin" },
];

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

const call = (path: string, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...admin.headers, ...headers },
    body: "{}",
  });

describe.each(routes)("$what ($path)", ({ path }) => {
  it("refuses a password-only admin session, and never calls the handler", async () => {
    const res = await call(path, { "x-test-methods": "none" });
    const body: any = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe("MFA_REQUIRED");
    expect(mockHandlerCalls).toEqual([]);
  });

  it("refuses a session that proved the factor but entered no recent code", async () => {
    const res = await call(path);
    const body: any = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe("REAUTH_REQUIRED");
    expect(mockHandlerCalls).toEqual([]);
  });

  // The admission arm, and the reason it is not optional: every case above proves a refusal, and
  // a guard wired with an inverted condition or a marker that can never match would pass all of
  // them while making it impossible for an admin to add another admin. This asserts the route
  // admits the session the guard is meant to admit.
  it("admits an admin session that entered a code inside the window", async () => {
    mockStepUpMarkers.set("recent-admin-mfa:admin:admin-1:admin-1-jti", new Date().toISOString());

    const res = await call(path);

    expect(res.status).toBe(200);
    expect(mockHandlerCalls).toHaveLength(1);
  });
});

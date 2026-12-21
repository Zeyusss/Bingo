// The two admin-service routes that mint an admin, driven through the real router **and the real
// session layer**.
//
// `admin-step-up-admin-minting.spec.ts` drives the same two routes with the session middleware
// doubled: it sets `req.authMethods` and `req.admin` by hand, so it proves the guard reads what the
// double gives it and nothing about whether the real middleware gives it the same thing. The
// second factor is decided from the `amr` claim of a signed access token, the re-entry marker is
// keyed on the session a signed refresh token names, and both of those are populated by the real
// `isAuthenticated` - a route can be gated and still be gated on a value nothing sets.
//
// So here the only things doubled are the ones that would need a database or a mail server: prisma
// (one admin row) and redis (a Map that answers the marker key), plus the controllers, so the
// assertion is that the handler was reached rather than what it wrote. The router, `isAuthenticated`,
// `isAuthenticatedFresh`, `isAdmin`, the CSRF guard, the rate limiter and `requireRecentAdminMfa`
// are the real ones.
//
// The three arms are the row's close condition, and each asserts its own code: `MFA_REQUIRED` and
// `REAUTH_REQUIRED` are different doors, and a case that accepted either would prove neither.
import crypto from "crypto";

const markers = new Map<string, string>();
const handlerCalls: string[] = [];

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async (key: string) => markers.get(String(key)) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      markers.set(String(key), String(value));
      return "OK";
    }),
    incr: jest.fn(async () => 1),
    pexpire: jest.fn(async () => 1),
    pttl: jest.fn(async () => 60_000),
    decr: jest.fn(async () => 0),
    del: jest.fn(async (...keys: any[]) => keys.flat().length),
  },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: {
      findUnique: jest.fn(async () => ({
        id: "admin-1",
        role: "admin",
        tokenVersion: 0,
        isBlocked: false,
        isDeleted: false,
        deletedAt: null,
        avatar: null,
      })),
    },
    sellers: { findUnique: jest.fn(async () => null) },
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/require-browser-origin", () => ({
  __esModule: true,
  requireBrowserOrigin: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("../../apps/admin-service/src/controllers/admin", () => {
  const handler = (req: any, res: any) => {
    handlerCalls.push(`${req.method} ${req.originalUrl}`);
    res.status(200).json({ ok: true });
  };
  return new Proxy({}, { get: () => handler });
});

import express from "express";
import cookieParser from "cookie-parser";
import * as jwt from "jsonwebtoken";
import { once } from "events";
import router from "../../apps/admin-service/src/routes/admin.routes";
import { sessionFor } from "../helpers/csrf-session";

const accessSecret = (): string => {
  if (!process.env.ACCESS_TOKEN_SECRET) {
    process.env.ACCESS_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
  }
  return process.env.ACCESS_TOKEN_SECRET;
};

// A signed access token with the claims the real middleware reads: the account, the session
// generation, and the methods the session was minted with.
const accessToken = (amr: string[] | undefined) =>
  jwt.sign({ id: "admin-1", role: "admin", tv: 0, ...(amr ? { amr } : {}) }, accessSecret(), {
    expiresIn: "15m",
  });

const routes = [
  { path: "/admin/api/add-new-admin", what: "minting an admin" },
  { path: "/admin/api/sellers/seller-1/promote-to-admin", what: "promoting a seller to admin" },
];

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
  markers.clear();
  handlerCalls.length = 0;
});

// The refresh cookie and the CSRF header come from the shared helper, so the request is one a
// browser could actually make; the access token is the session this case varies.
const call = (path: string, amr: string[] | undefined) => {
  const session = sessionFor("admin");
  const cookie = `${session.cookie}; admin_access_token=${accessToken(amr)}`;
  return fetch(`${base}${path}`, {
    method: "POST",
    // The helper's own headers carry the CSRF pair; the cookie is this one, which carries both
    // tokens - the refresh session the marker is keyed on and the access token this case varies.
    headers: { ...session.headers, "content-type": "application/json", cookie },
    body: "{}",
  });
};

describe.each(routes)("$what, through the real session layer ($path)", ({ path }) => {
  it("refuses a password-only session with MFA_REQUIRED and never reaches the handler", async () => {
    const res = await call(path, ["pwd"]);
    const body: any = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe("MFA_REQUIRED");
    expect(handlerCalls).toEqual([]);
  });

  it("refuses a factor session with no recent code with REAUTH_REQUIRED, not MFA_REQUIRED", async () => {
    const res = await call(path, ["pwd", "totp"]);
    const body: any = await res.json();

    expect(res.status).toBe(403);
    // The distinction the row asks for: this session proved the factor, so the door it is turned
    // away from is the re-entry one. A case that accepted either code would pass on a session the
    // guard refused for the wrong reason.
    expect(body.code).toBe("REAUTH_REQUIRED");
    expect(body.code).not.toBe("MFA_REQUIRED");
    expect(handlerCalls).toEqual([]);
  });

  it("admits a factor session whose code is inside the window, and reaches the handler", async () => {
    // The marker the guard reads, keyed on the session the refresh token names - written here with
    // the same key the helper's jti produces, because a marker that can never match would pass
    // every refusal case above while making the route impossible to use.
    markers.set("recent-admin-mfa:admin:admin-1:admin-1-jti", new Date().toISOString());

    const res = await call(path, ["pwd", "totp"]);

    expect(res.status).toBe(200);
    expect(handlerCalls).toHaveLength(1);
  });
});

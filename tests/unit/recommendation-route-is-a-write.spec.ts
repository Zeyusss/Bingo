// The recommendation route writes: its handler rewrites the caller's cached picks, so a GET
// was a state change any cache or link could replay. It is a POST now, and a POST on a cookie
// session carries the same role-scoped CSRF check the other services' writes carry.
//
// What this has to prove, in the order the risk sits:
// - A request with no session is refused before the handler, and a GET on the path is not a
//   route at all, so the method cannot drift back quietly.
// - A session that verifies but carries no token is refused with the CSRF failure code, which
//   is the arm that proves the check verifies a session rather than answering anonymous
//   requests.
// - The same session with the token derived from its own jti reaches the handler, which is what
//   pins the role list, the cookie name and the derivation together. Change ["user"] to
//   ["admin"] and two cases go red, not one: the 403 arm and the 200 arm, because both carry a
//   user session through the same role-scoped check.
import http from "http";
import express from "express";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { readFileSync } from "fs";
import { join } from "path";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { userAnalytics: { update: jest.fn() } },
}));
// The limiter is not what this file tests, and standing one up here would put a Redis store in
// front of the two arms this file is about. It passes through; the bucket is pinned by
// tests/unit/read-route-limits.spec.ts.
jest.mock("express-rate-limit", () => ({
  rateLimit: () => (_req: any, _res: any, next: any) => next(),
  ipKeyGenerator: () => "127.0.0.1",
}));
jest.mock("@packages/libs/redis/rate-limit-store", () => ({
  RedisRateLimitStore: class {
    init() {}
    increment() {}
    decrement() {}
    resetKey() {}
  },
}));
jest.mock("../../apps/recommendation-service/src/controllers/recommendation", () => ({
  getRecommendedProducts: jest.fn((req: any, res: any) => res.status(200).json({ ok: true })),
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  // Puts a user on the request, as the real guard does: the limiter keys its bucket on the
  // account after the guards, and a request with no identity would key on an address instead.
  default: jest.fn((req: any, res: any, next: any) => {
    req.user = { id: "user-1" };
    next();
  }),
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  hasUserAccount: jest.fn((req: any, res: any, next: any) => next()),
}));
jest.mock("@packages/middleware/require-browser-origin", () => ({
  requireBrowserOrigin: jest.fn((req: any, res: any, next: any) => next()),
}));

import router from "../../apps/recommendation-service/src/routes/recommendation.routes";
import { CSRF_HEADER, REFRESH_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import { deriveCsrfToken } from "@packages/libs/auth/csrf";

// The secret the CSRF check verifies a refresh cookie with, set the way
// tests/unit/csrf-double-submit.spec.ts sets it: a real signed refresh token is what makes the
// 403 and the 200 below reachable at all.
const SECRET = crypto.randomBytes(32).toString("hex");
process.env.REFRESH_TOKEN_SECRET = SECRET;

const PATH = "/api/get-recommendation-products";
const ROUTE_FILE = join(
  __dirname,
  "../../apps/recommendation-service/src/routes/recommendation.routes.ts",
);

const sessionCookie = (jti: string) =>
  `${REFRESH_COOKIE_BY_ROLE.user}=${jwt.sign(
    { id: "user-1", role: "user", jti, tv: 0 },
    SECRET,
    { expiresIn: "7d" },
  )}`;

const call = (port: number, method: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: PATH, method, headers }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });

const serve = () => {
  const app = express();
  app.use("/api", router);
  const server = app.listen(0);
  return { server, port: (server.address() as any).port };
};

it("refuses a POST that carries no session, before the handler runs", async () => {
  const { server, port } = serve();
  try {
    const { status, body } = await call(port, "POST");
    expect(status).toBe(401);
    expect(body).toContain("SESSION_MISSING");
  } finally {
    server.close();
  }
});

it("refuses a session that verifies when it carries no CSRF token", async () => {
  const { server, port } = serve();
  try {
    const { status, body } = await call(port, "POST", { Cookie: sessionCookie("jti-1") });
    expect(status).toBe(403);
    expect(body).toContain("CSRF_TOKEN_MISSING");
  } finally {
    server.close();
  }
});

it("takes the same session with the token derived from its own jti", async () => {
  const { server, port } = serve();
  try {
    const jti = "jti-2";
    const token = deriveCsrfToken("user", jti);
    expect(typeof token).toBe("string");
    const { status, body } = await call(port, "POST", {
      Cookie: sessionCookie(jti),
      [CSRF_HEADER]: String(token),
    });
    expect(status).toBe(200);
    expect(body).toContain("ok");
  } finally {
    server.close();
  }
});

it("is not registered as a GET, so the method cannot drift back", async () => {
  const { server, port } = serve();
  try {
    const { status } = await call(port, "GET");
    // No GET route is registered on this path, so the router has nothing to hand it to. A
    // route that went back to GET would answer here instead.
    expect(status).toBe(404);
  } finally {
    server.close();
  }
});

it("carries the role-scoped CSRF check after the guards and before the limiter", () => {
  // The chain's own order, read from the registration. Express names an anonymous middleware
  // layer after its function, and requireCsrf returns one, so identity is not available here;
  // the order of the identifiers in the registration is what this pins, and the cases above
  // prove the check is live rather than decorative.
  const source = readFileSync(ROUTE_FILE, "utf8");
  const registration = source.slice(source.indexOf("router.post("));
  const order = [
    "cookieParser()",
    "isAuthenticated",
    "hasUserAccount",
    "requireBrowserOrigin",
    "userCsrf",
    "rateLimit(",
    "getRecommendedProducts",
  ].map((name) => registration.indexOf(name));

  expect(order.every((at) => at > -1)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

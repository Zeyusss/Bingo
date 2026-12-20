// The guard on the money routes: a code entered within fifteen minutes, per session.
//
// Asserted on the refusal codes because they are what the admin app acts on: 403 with
// REAUTH_REQUIRED raises the code prompt, 503 says "we could not check" and must not be
// read as either pass or "enter a code". The marker is keyed on the browser's admin refresh
// session, so a marker written for another session is not this one's.
import express from "express";
import { once } from "events";
import * as jwt from "jsonwebtoken";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { users: { findUnique: jest.fn() }, sellers: { findUnique: jest.fn() } },
}));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() },
}));

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { isAdmin } from "@packages/middleware/authorizeRoles";
import { requireRecentAdminMfa } from "@packages/middleware/requireRecentAdminMfa";

const db = prisma as any;
const store = redis as any;
const ACCESS_SECRET = "test-access-token-secret";
const REFRESH_SECRET = "test-refresh-token-secret";
process.env.ACCESS_TOKEN_SECRET = ACCESS_SECRET;
process.env.REFRESH_TOKEN_SECRET = REFRESH_SECRET;

const adminRow = { id: "admin-1", role: "admin", tokenVersion: 0, isBlocked: false, isDeleted: false };

const accessToken = () =>
  jwt.sign({ id: "admin-1", role: "admin", tv: 0, amr: ["pwd", "totp"] }, ACCESS_SECRET, {
    expiresIn: "15m",
  });

const refreshToken = (jti = "session-1", id = "admin-1") =>
  jwt.sign({ id, role: "admin", jti, tv: 0, amr: ["pwd", "totp"] }, REFRESH_SECRET, {
    expiresIn: "12h",
  });

const handler = jest.fn((_req: any, res: any) => res.status(200).json({ ok: true }));

const app = express();
app.use((req: any, _res: any, next: any) => {
  req.cookies = Object.fromEntries(
    String(req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const eq = part.indexOf("=");
        return [part.slice(0, eq), part.slice(eq + 1)];
      }),
  );
  next();
});
app.post("/admin/withdraw", isAuthenticated, isAdmin, requireRecentAdminMfa, handler);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err?.statusCode ?? 500).json({ message: err?.message, code: err?.code });
});

let server: any;
let base = "";

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());

beforeEach(() => {
  jest.clearAllMocks();
  db.users.findUnique.mockResolvedValue(adminRow);
});

const decide = (refresh = refreshToken()) =>
  fetch(`${base}/admin/withdraw`, {
    method: "POST",
    headers: {
      cookie: `admin_access_token=${accessToken()}; admin_refresh_token=${refresh}`,
    },
  });

it("admits the action when a code was entered inside the window", async () => {
  store.get.mockResolvedValue(new Date().toISOString());
  const res = await decide();
  expect(res.status).toBe(200);
  expect(handler).toHaveBeenCalledTimes(1);
  // The marker is read under this session's key, not the account's.
  expect(store.get).toHaveBeenCalledWith("recent-admin-mfa:admin:admin-1:session-1");
});

it("refuses with REAUTH_REQUIRED when no code was entered, and the action never runs", async () => {
  store.get.mockResolvedValue(null);
  const res = await decide();
  expect(res.status).toBe(403);
  await expect(res.json()).resolves.toMatchObject({ code: "REAUTH_REQUIRED" });
  expect(handler).not.toHaveBeenCalled();
});

it("refuses when the code was entered more than fifteen minutes ago", async () => {
  store.get.mockResolvedValue(new Date(Date.now() - 16 * 60 * 1000).toISOString());
  const res = await decide();
  expect(res.status).toBe(403);
});

it("answers 503 when the marker could not be read, because that is not a pass", async () => {
  store.get.mockRejectedValue(new Error("redis down"));
  const res = await decide();
  expect(res.status).toBe(503);
  await expect(res.json()).resolves.toMatchObject({ code: "REAUTH_UNAVAILABLE" });
  expect(handler).not.toHaveBeenCalled();
});

it("does not accept another account's marker", async () => {
  store.get.mockResolvedValue(new Date().toISOString());
  const res = await decide(refreshToken("session-1", "admin-2"));
  expect(res.status).toBe(403);
  // No marker lookup at all: the session in the cookie is not this admin's.
  expect(store.get).not.toHaveBeenCalled();
  expect(handler).not.toHaveBeenCalled();
});

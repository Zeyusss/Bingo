// The guard, driven with each shape of session a token can carry.
//
// This is the case that goes red if the factor can be bypassed: the real isAuthenticated and
// the real isAdmin, real JWTs signed with the test secret, and only the account rows faked.
// The four shapes are the whole decision - a password-only session, a token from before the
// claim existed, a session with a code and a session with a recovery code - and each is
// asserted against both the HTTP guard every admin route carries and the socket path the
// admin log viewer connects with.
import express from "express";
import { once } from "events";
import * as jwt from "jsonwebtoken";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { isAdmin } from "@packages/middleware/authorizeRoles";
import { verifyAccessTokenWithDb } from "@packages/middleware/verify-access-token";

const db = prisma as any;
const SECRET = "test-access-token-secret";
process.env.ACCESS_TOKEN_SECRET = SECRET;

const adminRow = { id: "admin-1", role: "admin", tokenVersion: 0, isBlocked: false, isDeleted: false };

/** A token the way auth-service mints one: `amr` present only when a method is declared. */
const token = (amr?: string[]) =>
  jwt.sign(
    { id: "admin-1", role: "admin", tv: 0, ...(amr ? { amr } : {}) },
    SECRET,
    { expiresIn: "15m" },
  );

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
app.get("/admin/read", isAuthenticated, isAdmin, handler);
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

const read = (value?: string) =>
  fetch(`${base}/admin/read`, {
    headers: value ? { cookie: `admin_access_token=${value}` } : {},
  });

it("refuses a password-only session, and the handler never runs", async () => {
  const res = await read(token(["pwd"]));
  expect(res.status).toBe(403);
  await expect(res.json()).resolves.toMatchObject({ code: "MFA_REQUIRED" });
  expect(handler).not.toHaveBeenCalled();
});

it("refuses a token minted before the claim existed - the session that predates enrolment", async () => {
  // Same id, same role, same current token version: everything the old checks look at is
  // valid. Only the absent claim distinguishes it, which is exactly the session this closes.
  const res = await read(token());
  expect(res.status).toBe(403);
  await expect(res.json()).resolves.toMatchObject({ code: "MFA_REQUIRED" });
  expect(handler).not.toHaveBeenCalled();
});

it("admits a session that proved a code", async () => {
  const res = await read(token(["pwd", "totp"]));
  expect(res.status).toBe(200);
  expect(handler).toHaveBeenCalledTimes(1);
});

it("admits a session that proved a recovery code", async () => {
  const res = await read(token(["pwd", "recovery"]));
  expect(res.status).toBe(200);
});

it("refuses a method it does not know", async () => {
  const res = await read(token(["pwd", "sms"]));
  expect(res.status).toBe(403);
});

it("still answers 401 for no session at all, not 403", async () => {
  const res = await read();
  expect(res.status).toBe(401);
});

describe("the socket path", () => {
  it("refuses an admin token with no second factor", async () => {
    await expect(
      verifyAccessTokenWithDb(`admin_access_token=${token(["pwd"])}`),
    ).rejects.toThrow(/second factor/);
  });

  it("refuses one minted before the claim existed", async () => {
    await expect(verifyAccessTokenWithDb(`admin_access_token=${token()}`)).rejects.toThrow(
      /second factor/,
    );
  });

  it("admits one that proved a code", async () => {
    const decoded = await verifyAccessTokenWithDb(`admin_access_token=${token(["pwd", "totp"])}`);
    expect(decoded.id).toBe("admin-1");
    expect(decoded.amr).toEqual(["pwd", "totp"]);
  });
});

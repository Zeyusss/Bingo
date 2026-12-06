// A refused refresh leaves the browser holding a credential the server will keep
// refusing. A password change, a reset, a logout in another tab, a replayed
// rotation and a token sitting in the wrong role's cookie all land on the same
// answer - "No refresh token provided" - because the token no longer verifies and
// the payload that would name a role is gone with it.
//
// The clients only redirect when a refresh fails (the buyer on a protected route,
// the seller and admin apps on any failure) and none of them calls the logout
// endpoint, so the cookie stays until the next sign-in overwrites it unless the
// refusal clears it. The cookie names are all a refusal has left, which is why the
// scan keeps each name beside its value, and why it checks that a token belongs to
// the cookie it arrived in: a user token in the admin cookie would otherwise be
// accepted, and the name cleared afterwards would be the wrong one.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { users: { findUnique: jest.fn() }, sellers: { findUnique: jest.fn() } },
}));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    set: jest.fn(),
    get: jest.fn(),
    ttl: jest.fn(),
    del: jest.fn(),
    scan: jest.fn(),
  },
}));
jest.mock("@packages/libs/auth/session-revocation", () => ({
  __esModule: true,
  markSessionsRevoked: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  logger: {
    forRequest: () => ({
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
      authSuccess: jest.fn(),
      performanceMetric: jest.fn(),
    }),
  },
  stripe: {},
}));
jest.mock("../../apps/auth-service/src/utils/auth.helper", () => ({
  normalizePhone: (s: string) => s,
  phoneVariants: (s: string) => [s],
  validateRegistrationData: jest.fn(),
  verifyUserRegistrationOtp: jest.fn(),
  checkOtpRestrictions: jest.fn(),
  sendOtp: jest.fn(),
  trackOtpRequests: jest.fn(),
}));
jest.mock("../../apps/auth-service/src/utils/password-hash", () => ({
  hashPassword: async () => "hashed",
  rehashPasswordOnLogin: jest.fn(),
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

import crypto from "crypto";
import jwt from "jsonwebtoken";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { REFRESH_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import {
  issueRefreshToken,
  revokeAllRefreshTokens,
} from "../../apps/auth-service/src/utils/refresh-tokens";
import { refreshToken } from "../../apps/auth-service/src/controllers/auth/user-auth";

process.env.ACCESS_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
process.env.REFRESH_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");

const db = prisma as any;
const rds = redis as any;
const mockKv = new Map<string, string>();
const jar: Record<string, string> = {};

const account = {
  id: "user-tv",
  role: "user",
  tokenVersion: 3,
  isBlocked: false,
  isDeleted: false,
  email: "tv@example.com",
  name: "Tv",
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.cookie = jest.fn((name: string, value: string) => {
    jar[name] = value;
    return res;
  });
  res.clearCookie = jest.fn((name: string) => {
    delete jar[name];
    return res;
  });
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockKv.clear();
  for (const name of Object.keys(jar)) delete jar[name];

  db.users.findUnique.mockResolvedValue(account);
  db.sellers.findUnique.mockResolvedValue(null);

  rds.set.mockImplementation(async (key: string, value: string) => {
    mockKv.set(key, value);
    return "OK";
  });
  rds.get.mockImplementation(async (key: string) => mockKv.get(key) ?? null);
  rds.ttl.mockImplementation(async (key: string) => (mockKv.has(key) ? 3600 : -2));
  rds.del.mockImplementation(async (...keys: string[]) => {
    keys.forEach((key) => mockKv.delete(key));
    return keys.length;
  });
  rds.scan.mockImplementation(async (_cursor: string, _match: string, pattern: string) => {
    const prefix = pattern.slice(0, -1);
    return ["0", [...mockKv.keys()].filter((key) => key.startsWith(prefix))];
  });
});

const refresh = async (role?: "user" | "seller" | "admin") => {
  const res = makeRes();
  const next = jest.fn();
  await refreshToken(
    { cookies: { ...jar }, body: role ? { role } : {} } as any,
    res,
    next,
  );
  return { res, next };
};

it("clears the cookie a password change killed, when the browser presents it", async () => {
  // The reviewer's repro: a current token, revokeAllRefreshTokens, refresh. The
  // key is gone, so the request answers "no refresh token" - and before this the
  // cookie stayed in the jar to be presented on every later request.
  jar[REFRESH_COOKIE_BY_ROLE.user] = await issueRefreshToken(
    account.id,
    "user",
    account.tokenVersion,
  );
  await revokeAllRefreshTokens("user", account.id);

  const { res, next } = await refresh();

  expect(res.status).not.toHaveBeenCalledWith(201);
  expect(next.mock.calls[0][0].statusCode).toBe(400);
  expect(res.clearCookie).toHaveBeenCalledWith("refresh_token", expect.anything());
  expect(jar.refresh_token).toBeUndefined();
});

it("clears only the cookies that were presented", async () => {
  jar[REFRESH_COOKIE_BY_ROLE.user] = "not-a-token";
  jar[REFRESH_COOKIE_BY_ROLE.seller] = "also-not-a-token";

  const { res, next } = await refresh();

  expect(next.mock.calls[0][0].statusCode).toBe(400);
  expect(res.clearCookie).toHaveBeenCalledTimes(2);
  expect(jar.refresh_token).toBeUndefined();
  expect(jar.seller_refresh_token).toBeUndefined();
  // The admin cookie was never sent, so it is not this refusal's to clear.
  expect(res.clearCookie).not.toHaveBeenCalledWith("admin_refresh_token", expect.anything());
});

it("does not clear a role that was only asked for", async () => {
  // The app asked to refresh as admin and sent no admin cookie. A write to a
  // cookie the browser never presented is not this request's business.
  jar[REFRESH_COOKIE_BY_ROLE.user] = await issueRefreshToken(
    account.id,
    "user",
    account.tokenVersion,
  );

  const { res, next } = await refresh("admin");

  expect(next.mock.calls[0][0].statusCode).toBe(400);
  expect(res.clearCookie).not.toHaveBeenCalled();
  expect(jar.refresh_token).toBeDefined();
});

it("refuses a token that is sitting in another role's cookie, and clears that cookie", async () => {
  // A user token in the admin cookie used to be accepted as a user session: the
  // scan took the first token that verified, whatever name it was found under.
  jar[REFRESH_COOKIE_BY_ROLE.admin] = await issueRefreshToken(
    account.id,
    "user",
    account.tokenVersion,
  );

  const { res, next } = await refresh();

  expect(res.status).not.toHaveBeenCalledWith(201);
  expect(next.mock.calls[0][0].statusCode).toBe(400);
  expect(res.clearCookie).toHaveBeenCalledWith("admin_refresh_token", expect.anything());
  expect(jar.admin_refresh_token).toBeUndefined();
});

it("leaves every cookie alone when the lookup itself fails", async () => {
  // A Redis error is not a verdict on the token. While verifyRefreshToken caught
  // its own lookup and returned null, an outage was indistinguishable from a dead
  // key, and the refusal cleared every cookie the browser had - one transient
  // hiccup would have signed the whole site out for good.
  jar[REFRESH_COOKIE_BY_ROLE.user] = await issueRefreshToken(
    account.id,
    "user",
    account.tokenVersion,
  );
  rds.get.mockRejectedValue(new Error("redis unavailable"));

  const { res, next } = await refresh();

  expect(res.clearCookie).not.toHaveBeenCalled();
  expect(jar.refresh_token).toBeDefined();
  expect(res.status).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
});

it("still refreshes a session presented in its own cookie", async () => {
  jar[REFRESH_COOKIE_BY_ROLE.user] = await issueRefreshToken(
    account.id,
    "user",
    account.tokenVersion,
  );

  const { res, next } = await refresh();


  expect(res.status).toHaveBeenCalledWith(201);
  expect(next).not.toHaveBeenCalled();
  expect(res.clearCookie).not.toHaveBeenCalled();
  expect(jar.refresh_token).toBeDefined();
});

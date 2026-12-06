// A refresh token carries the session generation it was issued in, and the refresh
// handler checks it against the row before it mints anything. That is the check
// that does not depend on the order a revoke and a password write land in: a login
// that compared the old password and issued its key while a password change was
// writing leaves a key the revoke's scan had already passed, and the version bump
// never reaches it. Without this check the stale case below mints a new access
// token and answers 201.
//
// The happy path sits beside it because the failure direction here is signing
// people out: a current session has to keep refreshing, and the token it gets
// back has to carry the version so the next refresh works too. The grace case
// pins the deploy: a token with no version is accepted once and replaced by a
// versioned one, and that one refreshes again.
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
import { ACCESS_COOKIE_BY_ROLE, REFRESH_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import { issueRefreshToken } from "../../apps/auth-service/src/utils/refresh-tokens";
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

const refresh = async (role: "user" | "seller" | "admin" = "user") => {
  const res = makeRes();
  const next = jest.fn();
  await refreshToken({ cookies: { ...jar }, body: { role } } as any, res, next);
  return { res, next };
};

const keysFor = (role: string, id: string) => `refresh:${role}:${id}:`;
const liveKeysFor = (role: string, id: string) =>
  [...mockKv.keys()].filter((key) => key.startsWith(keysFor(role, id)));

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

it("refuses a token from before the account's last password change, and removes it", async () => {
  jar.refresh_token = await issueRefreshToken(account.id, "user", 2); // issued at 2, account at 3

  const { res, next } = await refresh();

  expect(res.status).not.toHaveBeenCalledWith(201);
  expect(res.cookie).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  const error = next.mock.calls[0][0];
  expect(error.statusCode).toBe(401);
  expect(error.code).toBe("SESSION_STALE");
  // The key is gone, so the dead session cannot be retried either.
  expect(liveKeysFor("user", account.id)).toEqual([]);
});

it("clears that role's refresh cookie when it refuses, and nothing else", async () => {
  // The browser cannot tell a dead refresh cookie from a live one. Every client
  // redirects when its refresh fails - the buyer only on a protected route, the
  // seller and admin apps on any failure - and none of them calls the logout
  // endpoint, so without this the dead cookie is presented on every later
  // request until the next sign-in overwrites it.
  jar[REFRESH_COOKIE_BY_ROLE.user] = await issueRefreshToken(account.id, "user", 2);
  jar[ACCESS_COOKIE_BY_ROLE.user] = "access-cookie-untouched";

  const { res, next } = await refresh();

  expect(next.mock.calls[0][0].code).toBe("SESSION_STALE");
  expect(res.clearCookie).toHaveBeenCalledWith("refresh_token", expect.anything());
  expect(res.clearCookie).toHaveBeenCalledTimes(1);
  expect(jar.refresh_token).toBeUndefined();
  // The access cookie is not this refusal's business: it expires on its own.
  expect(jar.access_token).toBe("access-cookie-untouched");
});

it("drops the admin refresh cookie when a demoted admin refreshes into the user role", async () => {
  // The row is the authority on demotion. The rotation writes the user cookies,
  // and the admin cookie the browser presented would otherwise stay there with a
  // retired key: it cannot mint, but every later request presents it.
  jar[REFRESH_COOKIE_BY_ROLE.admin] = await issueRefreshToken(
    account.id,
    "admin",
    account.tokenVersion,
  );

  const { res, next } = await refresh("admin");

  expect(res.status).toHaveBeenCalledWith(201);
  expect(next).not.toHaveBeenCalled();
  expect(jar.admin_refresh_token).toBeUndefined();
  expect(jar.refresh_token).toBeDefined();
  expect(res.clearCookie).toHaveBeenCalledTimes(1);
  expect(res.clearCookie).toHaveBeenCalledWith("admin_refresh_token", expect.anything());
});

it("clears nothing when the session keeps its role", async () => {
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

it("answers for a restricted account before it answers about the session generation", async () => {
  // A stale session on a blocked account gains nothing from refreshing, and the
  // account's real state is the more useful thing to say.
  db.users.findUnique.mockResolvedValue({ ...account, isBlocked: true });
  jar.refresh_token = await issueRefreshToken(account.id, "user", 2);

  const { res, next } = await refresh();

  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ restricted: true }));
  expect(next).not.toHaveBeenCalled();
});

it("refreshes a current session, and the token it hands back refreshes again", async () => {
  jar.refresh_token = await issueRefreshToken(account.id, "user", account.tokenVersion);

  const first = await refresh();

  expect(first.res.status).toHaveBeenCalledWith(201);
  expect(first.next).not.toHaveBeenCalled();
  expect(jar.access_token).toBeDefined();
  const rotated = jwt.verify(
    jar.refresh_token,
    process.env.REFRESH_TOKEN_SECRET as string,
  ) as { tv?: number };
  expect(rotated.tv).toBe(account.tokenVersion);

  const second = await refresh();

  expect(second.res.status).toHaveBeenCalledWith(201);
  expect(second.next).not.toHaveBeenCalled();
});

it("refuses a replay of the same unversioned cookie, so the grace cannot renew itself", async () => {
  // The grace ends because every refresh retires the key it used: a legacy token
  // works once, and a replay of that same cookie finds a retired key. Without the
  // retirement a legacy cookie would mint a fresh seven-day token on every use,
  // and the grace would renew itself instead of expiring seven days after deploy.
  const legacyJti = "legacy-replay";
  const legacy = jwt.sign(
    { id: account.id, role: "user", jti: legacyJti },
    process.env.REFRESH_TOKEN_SECRET as string,
    { expiresIn: "7d" },
  );
  mockKv.set(`${keysFor("user", account.id)}${legacyJti}`, "1");

  jar.refresh_token = legacy;
  const first = await refresh();
  expect(first.res.status).toHaveBeenCalledWith(201);
  const rotatedToken = jar.refresh_token;
  expect(rotatedToken).not.toBe(legacy);

  // The same cookie again, not the rotated one.
  jar.refresh_token = legacy;
  const replay = await refresh();

  expect(replay.res.status).not.toHaveBeenCalledWith(201);
  expect(replay.res.cookie).not.toHaveBeenCalled();
  expect(replay.next).toHaveBeenCalledTimes(1);
  // The rotated-replay path answers as a missing token: verifyRefreshToken
  // returns null and the handler reports no refresh token (400), after revoking
  // the account's sessions. The status is pre-existing behaviour; the outcome -
  // nothing minted and every key of that account gone - is what this case pins.
  expect(replay.next.mock.calls[0][0].statusCode).toBe(400);
  expect(liveKeysFor("user", account.id)).toEqual([]);
});

it("accepts a token with no version once, and hands back a versioned one", async () => {
  // What a token issued before this shipped looks like: signed by us, no tv.
  const legacyJti = "legacy-jti";
  jar.refresh_token = jwt.sign(
    { id: account.id, role: "user", jti: legacyJti },
    process.env.REFRESH_TOKEN_SECRET as string,
    { expiresIn: "7d" },
  );
  mockKv.set(`${keysFor("user", account.id)}${legacyJti}`, "1");

  const first = await refresh();

  expect(first.res.status).toHaveBeenCalledWith(201);
  const rotated = jwt.verify(
    jar.refresh_token,
    process.env.REFRESH_TOKEN_SECRET as string,
  ) as { tv?: number };
  expect(rotated.tv).toBe(account.tokenVersion);

  const second = await refresh();

  expect(second.res.status).toHaveBeenCalledWith(201);
  expect(second.next).not.toHaveBeenCalled();
});

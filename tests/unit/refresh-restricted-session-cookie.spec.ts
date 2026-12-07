// The refresh controller refuses an otherwise-valid session in two places after
// the token has verified: the account is blocked or deleted, and the account row
// is gone. Neither cleared the cookie the browser presented, and the clients
// cannot clear an httpOnly cookie themselves - the buyer signs out on a refusal
// for a protected route, the seller and admin apps on any failure - so the
// cookie stayed in the browser with a live key behind it. Every later protected
// request 401s, each 401 triggers a refresh, and each refresh 401s again.
//
// The two branches answer differently on purpose. A missing account has nothing
// to come back to, so the key goes with the cookie. A restricted account may be
// unrestricted later, and whether it should pick its session back up is not a
// decision this fix makes: the key lives out its seven days and the cookie is
// gone, so nothing can present it.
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
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { REFRESH_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import { issueRefreshToken } from "../../apps/auth-service/src/utils/refresh-tokens";
import { markSessionsRevoked } from "@packages/libs/auth/session-revocation";
import { refreshToken } from "../../apps/auth-service/src/controllers/auth/user-auth";

process.env.ACCESS_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
process.env.REFRESH_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");

const db = prisma as any;
const rds = redis as any;
const revokedSessions = markSessionsRevoked as jest.Mock;
const mockKv = new Map<string, string>();
const jar: Record<string, string> = {};

const account = {
  id: "user-restricted",
  role: "user",
  tokenVersion: 3,
  isBlocked: false,
  isDeleted: false,
  email: "restricted@example.com",
  name: "Restricted",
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

const presentSession = async () => {
  const token = await issueRefreshToken(account.id, "user", account.tokenVersion);
  jar[REFRESH_COOKIE_BY_ROLE.user] = token;
  return token;
};

const refresh = async () => {
  const res = makeRes();
  const next = jest.fn();
  await refreshToken({ cookies: { ...jar }, body: {} } as any, res, next);
  return { res, next };
};

it("clears the cookie of a blocked account, and leaves its key to expire", async () => {
  await presentSession();
  db.users.findUnique.mockResolvedValue({ ...account, isBlocked: true });

  const { res, next } = await refresh();

  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json.mock.calls[0][0].restricted).toBe(true);
  // The options have to match the set's or the browser keeps the cookie: both
  // carry path "/" and no Domain, and a Domain added to one and not the other
  // would leave the cookie in place with the suite still green.
  expect(res.clearCookie).toHaveBeenCalledWith(
    "refresh_token",
    expect.objectContaining({ path: "/" }),
  );
  expect(res.clearCookie.mock.calls[0][1]).not.toHaveProperty("domain");
  expect(jar.refresh_token).toBeUndefined();
  // Taking the sockets down would settle the product question - does a blocked
  // account resume when unblocked - in the direction this fix deliberately
  // leaves open.
  expect(revokedSessions).not.toHaveBeenCalled();
  // The product question - does a blocked account resume when unblocked - is not
  // answered here: the key is untouched, and with no cookie nothing presents it.
  expect(rds.del).not.toHaveBeenCalled();
  expect([...mockKv.keys()]).toHaveLength(1);
  expect(next).not.toHaveBeenCalled();
});

it("clears the cookie of a deleted account the same way", async () => {
  await presentSession();
  db.users.findUnique.mockResolvedValue({ ...account, isDeleted: true });

  const { res } = await refresh();

  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json.mock.calls[0][0].restricted).toBe(true);
  expect(res.clearCookie).toHaveBeenCalledWith("refresh_token", expect.anything());
  expect(jar.refresh_token).toBeUndefined();
});

it("clears the cookie and the key when the account row is gone", async () => {
  // Nothing can ever accept this token again: the account it names does not
  // exist, so the key is not left to be presented by a cookie that survived.
  await presentSession();
  db.users.findUnique.mockResolvedValue(null);

  const { res, next } = await refresh();

  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0].statusCode).toBe(401);
  expect(next.mock.calls[0][0].message).toContain("not found");
  expect(res.clearCookie).toHaveBeenCalledWith(
    "refresh_token",
    expect.objectContaining({ path: "/" }),
  );
  expect(jar.refresh_token).toBeUndefined();
  expect([...mockKv.keys()]).toHaveLength(0);
  // No session of the account is left, so the sockets of every device go down
  // with it - which is what this branch does and the restricted one does not.
  expect(revokedSessions).toHaveBeenCalled();
});

it("still rotates a healthy session, so the clear is not a blanket sign-out", async () => {
  const presented = await presentSession();

  const { res, next } = await refresh();

  expect(res.status).toHaveBeenCalledWith(201);
  expect(res.clearCookie).not.toHaveBeenCalled();
  expect(jar.refresh_token).toBeDefined();
  expect(jar.refresh_token).not.toBe(presented);
  expect(next).not.toHaveBeenCalled();
});

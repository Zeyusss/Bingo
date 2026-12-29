// The re-auth marker outlives the refresh-token id it was written under.
//
// The key is `recent-auth:{role}:{id}:{jti}`, and the jti is minted fresh on every refresh
// (`issueRefreshToken`, apps/auth-service/src/utils/refresh-tokens.ts). A marker keyed to it and
// left there therefore dies the moment the session refreshes: the seller proves the password, the
// app's socket reconnects and refreshes seconds later, and the next gated write asks for the
// password again well inside the fifteen minutes the screen promises. That is the failure the
// marker exists to prevent, and it was reachable because the refresh route carried the admin's
// step-up marker across the rotation and not the seller's.
//
// These cases drive the route, not the helper, with a real marker in a fake store: what has to
// hold is that the marker written under the id the refresh retires is readable under the id it
// minted, with the time it was written and the life it had left. The second and third cases are
// the two ways a carry could go wrong - resurrecting an expired marker, and moving one into a
// role the session was not signed in as.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), ttl: jest.fn(), del: jest.fn() },
}));

// One logger object for the whole file, so a case can read what the route recorded. `mockLog` is
// named for the jest hoist rule; the route asks `forRequest` once per call and every call gets this.
const mockLog = {
  info: jest.fn(),
  debug: jest.fn(),
  error: jest.fn(),
  warning: jest.fn(),
  authSuccess: jest.fn(),
  performanceMetric: jest.fn(),
};
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  __esModule: true,
  logger: { forRequest: () => mockLog, warning: mockLog.warning },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn() },
  },
}));

jest.mock("../../apps/auth-service/src/utils/refresh-tokens", () => ({
  __esModule: true,
  verifyRefreshToken: jest.fn(),
  issueRefreshToken: jest.fn(),
  retireRefreshToken: jest.fn(),
  revokeRefreshTokensFromCookies: jest.fn(),
  REFRESH_COOKIE_BY_ROLE: {
    user: "refresh_token",
    seller: "seller_refresh_token",
    admin: "admin_refresh_token",
  },
}));

jest.mock("../../apps/auth-service/src/utils/access-token", () => ({
  __esModule: true,
  signAccessToken: jest.fn(),
}));

jest.mock("../../apps/auth-service/src/utils/cookies/setCookie", () => ({
  __esModule: true,
  setAccessCookie: jest.fn(),
  setRefreshCookie: jest.fn(),
  clearAuthCookies: jest.fn(),
  clearRefreshCookie: jest.fn(),
  clearRefreshCookieNamed: jest.fn(),
}));

import jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import {
  ADMIN_MFA_TTL_SECONDS,
  RECENT_AUTH_TTL_SECONDS,
  recentAdminMfaAt,
  recentAuthAt,
  recordRecentAdminMfa,
  recordRecentAuth,
} from "@packages/libs/auth/recent-reauth";
import {
  issueRefreshToken,
  verifyRefreshToken,
} from "../../apps/auth-service/src/utils/refresh-tokens";
import { signAccessToken } from "../../apps/auth-service/src/utils/access-token";
import { refreshToken } from "../../apps/auth-service/src/controllers/auth/user-auth";

const SECRET = "test-refresh-secret";
const db = prisma as any;
const redisGet = redis.get as jest.Mock;
const redisSet = redis.set as jest.Mock;
const redisTtl = redis.ttl as jest.Mock;

// A store with the three calls the markers make: write with a TTL, read, and ask what life is
// left. Anything else the module might reach for is deliberately absent, so a carry that grew a
// new dependency fails here rather than in production.
const store = new Map<string, { value: string; ttl: number }>();

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const next = jest.fn();

// A refresh of one session: the token that verified names `from`, the mint names `to`.
const refreshFrom = async (options: {
  decoded: Record<string, unknown>;
  account: Record<string, unknown>;
  to: string;
  cookie: "seller_refresh_token" | "admin_refresh_token" | "refresh_token";
  role: "seller" | "admin" | "user";
}) => {
  (verifyRefreshToken as jest.Mock).mockResolvedValue({ tv: 0, ...options.decoded });
  if (options.role === "seller") db.sellers.findUnique.mockResolvedValue(options.account);
  else db.users.findUnique.mockResolvedValue(options.account);
  (signAccessToken as jest.Mock).mockReturnValue("access");
  (issueRefreshToken as jest.Mock).mockResolvedValue(
    jwt.sign({ ...options.decoded, jti: options.to }, SECRET),
  );
  const res = makeRes();
  await refreshToken(
    { cookies: { [options.cookie]: "old" }, body: { role: options.role } } as any,
    res,
    next,
  );
  return res;
};

beforeEach(() => {
  process.env.REFRESH_TOKEN_SECRET = SECRET;
  store.clear();
  jest.clearAllMocks();
  redisSet.mockImplementation((key: string, value: string, _mode: string, ttl: number) => {
    store.set(key, { value, ttl });
    return Promise.resolve("OK");
  });
  redisGet.mockImplementation((key: string) => Promise.resolve(store.get(key)?.value ?? null));
  redisTtl.mockImplementation((key: string) => Promise.resolve(store.get(key)?.ttl ?? -2));
});

it("keeps a seller's password re-entry through the refresh that rotates the session id", async () => {
  const at = new Date("2026-12-23T10:00:00Z");
  await recordRecentAuth({ role: "seller", id: "seller-1", jti: "j1" }, "payout_destination", at);
  // Four minutes of the window already spent, so a carry that recomputed the life from the
  // timestamp instead of reading it would be caught by the TTL as well as the time.
  store.set("recent-auth:seller:seller-1:j1:payout_destination", { value: at.toISOString(), ttl: 4 * 60 });

  const res = await refreshFrom({
    decoded: { id: "seller-1", role: "seller", jti: "j1" },
    account: { id: "seller-1", tokenVersion: 0, isBlocked: false, isDeleted: false },
    to: "j2",
    cookie: "seller_refresh_token",
    role: "seller",
  });

  expect(res.status).toHaveBeenCalledWith(201);
  expect(next).not.toHaveBeenCalled();
  // The whole point: the id the browser now carries still answers with the time the password was
  // proved. Without the carry this is null and the seller is asked again.
  await expect(recentAuthAt({ role: "seller", id: "seller-1", jti: "j2" }, "payout_destination")).resolves.toEqual(at);
  // And the window is not extended by moving it.
  expect(store.get("recent-auth:seller:seller-1:j2:payout_destination")?.ttl).toBe(4 * 60);
});

it("does not resurrect a marker that had already run out", async () => {
  const at = new Date("2026-12-23T09:00:00Z");
  // Written, then out of life: the key is still there with a TTL of zero, which is what Redis
  // reports for a key it is about to drop.
  store.set("recent-auth:seller:seller-1:j1:payout_destination", { value: at.toISOString(), ttl: 0 });

  await refreshFrom({
    decoded: { id: "seller-1", role: "seller", jti: "j1" },
    account: { id: "seller-1", tokenVersion: 0, isBlocked: false, isDeleted: false },
    to: "j2",
    cookie: "seller_refresh_token",
    role: "seller",
  });

  await expect(recentAuthAt({ role: "seller", id: "seller-1", jti: "j2" }, "payout_destination")).resolves.toBeNull();
});

it("does not carry a marker whose key has no expiry, because a carry with no life is not one", async () => {
  const at = new Date("2026-12-23T10:00:00Z");
  // Redis answers -1 for a key that exists with no expiry set. Carrying it would move the marker
  // to the new id with an EX of -1, which is not a window: it is a key with no end, and a
  // password re-entry that never expires is worse than one that expires early.
  store.set("recent-auth:seller:seller-1:j1:payout_destination", { value: at.toISOString(), ttl: -1 });

  await refreshFrom({
    decoded: { id: "seller-1", role: "seller", jti: "j1" },
    account: { id: "seller-1", tokenVersion: 0, isBlocked: false, isDeleted: false },
    to: "j2",
    cookie: "seller_refresh_token",
    role: "seller",
  });

  expect([...store.keys()].filter((key) => key.endsWith(":j2"))).toEqual([]);
  // And nothing was written with an expiry at or below zero, which is how that key would have
  // been produced.
  const writesWithNoLife = redisSet.mock.calls.filter(
    ([, , mode, ttl]) => mode === "EX" && Number(ttl) <= 0,
  );
  expect(writesWithNoLife).toEqual([]);
  await expect(recentAuthAt({ role: "seller", id: "seller-1", jti: "j2" }, "payout_destination")).resolves.toBeNull();
});

it("carries the admin's code entry across the rotation too, which is what it already did", async () => {
  const at = new Date("2026-12-23T10:00:00Z");
  await recordRecentAdminMfa({ role: "admin", id: "user-3", jti: "j1" }, at);
  expect(store.get("recent-admin-mfa:admin:user-3:j1")?.ttl).toBe(ADMIN_MFA_TTL_SECONDS);

  await refreshFrom({
    decoded: { id: "user-3", role: "admin", jti: "j1", amr: ["pwd", "totp"] },
    account: { id: "user-3", role: "admin", tokenVersion: 0, isBlocked: false, isDeleted: false },
    to: "j2",
    cookie: "admin_refresh_token",
    role: "admin",
  });

  await expect(recentAdminMfaAt({ role: "admin", id: "user-3", jti: "j2" })).resolves.toEqual(at);
});

it("carries nothing into a role the session was not signed in as", async () => {
  const at = new Date("2026-12-23T10:00:00Z");
  await recordRecentAuth({ role: "seller", id: "seller-1", jti: "j1" }, "payout_destination", at);
  // A marker on the session that is about to change role, which is what makes this case a test:
  // without it there is nothing to carry and the assertion below holds whether the route's guard
  // is there or not. A guard removal has to red this, or the case is decoration.
  await recordRecentAdminMfa({ role: "admin", id: "user-3", jti: "j1" }, at);

  // A demoted admin: the key names the role, and the marker belongs to the session the operator
  // signed in as, not to the storefront session it just became.
  await refreshFrom({
    decoded: { id: "user-3", role: "admin", jti: "j1", amr: ["pwd", "totp"] },
    account: { id: "user-3", role: "user", tokenVersion: 0, isBlocked: false, isDeleted: false },
    to: "j2",
    cookie: "admin_refresh_token",
    role: "admin",
  });

  expect([...store.keys()].filter((key) => key.endsWith(":j2"))).toEqual([]);
  // The seller marker written above is untouched by a refresh that was never its session.
  await expect(recentAuthAt({ role: "seller", id: "seller-1", jti: "j1" }, "payout_destination")).resolves.toEqual(at);
  expect(RECENT_AUTH_TTL_SECONDS).toBe(15 * 60);
});

// The failure that used to be invisible. The bare catch swallowed a carry that threw, so the one
// record of why a seller was asked for the password again inside the fifteen minutes the screen
// promises was the seller's own memory of it. The case reads the log, which is the only place the
// difference can be seen: the store alone cannot tell a carry that failed from one never asked for.
it("records a carry that failed instead of swallowing it, and still finishes the refresh", async () => {
  store.set("recent-auth:seller:seller-1:j1:payout_destination", {
    value: new Date("2026-12-23T10:00:00Z").toISOString(),
    ttl: 9 * 60,
  });
  // Redis answers the TTL and then drops the connection on the marker's own read, which is the shape
  // of the failure: the carry throws, and the route has to say so rather than look like a session
  // that never had a marker. Scoped to the marker's keys so nothing earlier in the route is hit.
  redisGet.mockImplementation((key: string) =>
    String(key).startsWith("recent-auth:")
      ? Promise.reject(new Error("redis is unreachable"))
      : Promise.resolve(store.get(key)?.value ?? null),
  );

  const res = await refreshFrom({
    decoded: { id: "seller-1", role: "seller", jti: "j1" },
    account: { id: "seller-1", tokenVersion: 0, isBlocked: false, isDeleted: false },
    to: "j2",
    cookie: "seller_refresh_token",
    role: "seller",
  });

  // The refresh is not refused for it: a Redis blip must not sign a seller out.
  expect(res.status).toHaveBeenCalledWith(201);
  expect(mockLog.warning).toHaveBeenCalledWith(expect.stringContaining("re-auth marker not carried"));
});

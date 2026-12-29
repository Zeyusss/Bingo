// The password re-entry behind a payout destination change.
//
// C6 is only real if the marker belongs to one browser's session and the guard refuses
// everything else - no marker, an old one, another account's, a Redis that cannot answer.
// These tests drive the guard itself, not a helper it might call differently.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));

import jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";
import {
  RECENT_AUTH_TTL_SECONDS,
  recentAuthAt,
  recordRecentAuth,
  sessionFromRefreshToken,
} from "@packages/libs/auth/recent-reauth";
import { requireRecentReauth } from "@packages/middleware/requireRecentReauth";
import { REAUTH_WINDOW_MINUTES } from "@packages/utils/seller-payout-destinations";

const SECRET = "test-refresh-secret";
const redisGet = redis.get as jest.Mock;
const redisSet = redis.set as jest.Mock;

const refreshToken = (payload: Record<string, unknown>) =>
  jwt.sign({ tv: 0, ...payload }, SECRET);

const response = () => {
  const res: any = { statusCode: 0, body: null, headersSent: false };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    res.headersSent = true;
    return res;
  };
  return res;
};

const request = (options: {
  sellerId?: string | null;
  refresh?: string | null;
  role?: string;
}) => ({
  seller: options.sellerId === null ? undefined : { id: options.sellerId ?? "seller_1" },
  cookies: options.refresh ? { seller_refresh_token: options.refresh } : {},
});

beforeEach(() => {
  process.env.REFRESH_TOKEN_SECRET = SECRET;
  redisGet.mockReset();
  redisSet.mockReset();
});

describe("the marker belongs to one session", () => {
  it("is written with the window as its expiry, and reads back as a time", async () => {
    const at = new Date("2026-12-08T10:00:00Z");
    await recordRecentAuth({ role: "seller", id: "seller_1", jti: "j1" }, "payout_destination", at);
    expect(redisSet).toHaveBeenCalledWith(
      "recent-auth:seller:seller_1:j1:payout_destination",
      at.toISOString(),
      "EX",
      RECENT_AUTH_TTL_SECONDS,
    );
    expect(RECENT_AUTH_TTL_SECONDS).toBe(REAUTH_WINDOW_MINUTES * 60);

    redisGet.mockResolvedValue(at.toISOString());
    await expect(
      recentAuthAt({ role: "seller", id: "seller_1", jti: "j1" }, "payout_destination"),
    ).resolves.toEqual(at);
    expect(redisGet).toHaveBeenCalledWith("recent-auth:seller:seller_1:j1:payout_destination");
  });

  it("is null when the session never re-authenticated", async () => {
    redisGet.mockResolvedValue(null);
    await expect(
      recentAuthAt({ role: "seller", id: "seller_1", jti: "j1" }, "payout_destination"),
    ).resolves.toBeNull();
  });

  it("reads the session from a signed refresh token and nothing else", () => {
    expect(
      sessionFromRefreshToken(refreshToken({ id: "seller_1", role: "seller", jti: "j1" })),
    ).toEqual({ role: "seller", id: "seller_1", jti: "j1" });
    // Another secret, no jti, and nothing at all are all "no session".
    const foreign = jwt.sign({ id: "seller_1", role: "seller", jti: "j1" }, "other");
    expect(sessionFromRefreshToken(foreign)).toBeNull();
    expect(sessionFromRefreshToken(refreshToken({ id: "seller_1", role: "seller" }))).toBeNull();
    expect(sessionFromRefreshToken(undefined)).toBeNull();
  });
});

describe("the guard on a destination change", () => {
  it("passes a session that re-authenticated five minutes ago", async () => {
    redisGet.mockResolvedValue(new Date(Date.now() - 5 * 60 * 1000).toISOString());
    const next = jest.fn();
    const res = response();
    await requireRecentReauth("payout_destination")(
      request({ refresh: refreshToken({ id: "seller_1", role: "seller", jti: "j1" }) }),
      res,
      next,
    );
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBe(0);
  });

  it("refuses a session that re-authenticated twenty minutes ago", async () => {
    redisGet.mockResolvedValue(new Date(Date.now() - 20 * 60 * 1000).toISOString());
    const next = jest.fn();
    const res = response();
    await requireRecentReauth("payout_destination")(
      request({ refresh: refreshToken({ id: "seller_1", role: "seller", jti: "j1" }) }),
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe("REAUTH_REQUIRED");
  });

  it("refuses a session with no marker at all, and never reads another account's", async () => {
    const next = jest.fn();
    const res = response();
    await requireRecentReauth("payout_destination")(
      request({ refresh: refreshToken({ id: "seller_1", role: "seller", jti: "j1" }) }),
      res,
      next,
    );
    // No marker: the guard refuses without asking Redis for one.
    redisGet.mockResolvedValue(null);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);

    const other = response();
    const otherNext = jest.fn();
    await requireRecentReauth("payout_destination")(
      request({ refresh: refreshToken({ id: "seller_2", role: "seller", jti: "j9" }) }),
      other,
      otherNext,
    );
    expect(otherNext).not.toHaveBeenCalled();
    expect(other.statusCode).toBe(403);
    // The marker of another account's session is never even looked up for this seller.
    expect(redisGet).not.toHaveBeenCalledWith("recent-auth:seller:seller_2:j9:payout_destination");
  });

  it("refuses a buyer's refresh token presented on a seller route", async () => {
    redisGet.mockResolvedValue(new Date().toISOString());
    const next = jest.fn();
    const res = response();
    await requireRecentReauth("payout_destination")(
      request({ refresh: refreshToken({ id: "seller_1", role: "user", jti: "j1" }) }),
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  it("answers 503 when the marker cannot be read, rather than letting the change through", async () => {
    redisGet.mockRejectedValue(new Error("redis down"));
    const next = jest.fn();
    const res = response();
    await requireRecentReauth("payout_destination")(
      request({ refresh: refreshToken({ id: "seller_1", role: "seller", jti: "j1" }) }),
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("REAUTH_UNAVAILABLE");
  });

  it("answers 401 when the route reaches it with no seller on the request", async () => {
    const next = jest.fn();
    const res = response();
    await requireRecentReauth("payout_destination")(request({ sellerId: null }), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });
});

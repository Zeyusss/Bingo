// /refresh-token was limited only at the gateway. That is a control one hop away,
// and the route is reachable without it, so the service carries its own bucket.
//
// Two things are pinned here, and the second is the one that matters: a burst
// larger than the gateway's own default still gets through. Refresh is an
// ordinary client action - every 15 minutes per open tab - and a service bucket
// that bound before the gateway's would answer 429 to normal traffic, which on
// this route is a browser that cannot renew its session.
jest.mock("@packages/libs/redis", () => {
  const counts = new Map<string, number>();
  return {
    __esModule: true,
    default: {
      __counts: counts,
      incr: jest.fn(async (key: string) => {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      }),
      pexpire: jest.fn(async () => 1),
      pttl: jest.fn(async () => 60_000),
      decr: jest.fn(async (key: string) => {
        const next = (counts.get(key) ?? 0) - 1;
        counts.set(key, next);
        return next;
      }),
      del: jest.fn(async (key: string) => {
        counts.delete(key);
        return 1;
      }),
    },
  };
});

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn() },
    admins: { findUnique: jest.fn() },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/imagekit", () => ({ imagekit: { upload: jest.fn(), deleteFile: jest.fn() } }));
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  __esModule: true,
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

import redis from "@packages/libs/redis";
import {
  refreshLimiterOptions,
  refreshRateLimiter,
} from "../../apps/auth-service/src/middleware/loginRateLimiter";
import authRoutes from "../../apps/auth-service/src/routes/auth.routes";

const counts = (redis as any).__counts as Map<string, number>;

const hit = async (ip = "203.0.113.7") => {
  const req: any = {
    ip,
    socket: {},
    method: "POST",
    baseUrl: "/api",
    path: "/refresh-token",
    route: { path: "/refresh-token" },
    headers: {},
    app: { get: () => "loopback, linklocal, uniquelocal" },
  };
  const res: any = {
    headers: {} as Record<string, unknown>,
    statusCode: 200,
    body: undefined as unknown,
    setHeader: (name: string, value: unknown) => {
      res.headers[name.toLowerCase()] = value;
    },
    set: (values: Record<string, unknown>) => {
      for (const [name, value] of Object.entries(values)) res.headers[name.toLowerCase()] = value;
    },
    status: jest.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: jest.fn((body: unknown) => {
      res.body = body;
      return res;
    }),
    send: jest.fn((body: unknown) => {
      res.body = body;
      return res;
    }),
    end: jest.fn(),
  };
  const next = jest.fn();
  await refreshRateLimiter(req, res, next);
  return { res, next };
};

beforeEach(() => {
  counts.clear();
});

it("is attached to the refresh route itself", () => {
  const layers = (authRoutes as any).stack.filter((layer: any) => layer.route);
  const refresh = layers.find((layer: any) => layer.route.path === "/refresh-token");
  expect(refresh).toBeDefined();
  expect(refresh.route.stack[0].handle).toBe(refreshRateLimiter);
});

it("counts successful refreshes, and says so in its options", () => {
  // The login limiter skips successes so a shared address never spends its login
  // allowance on real logins. This one must not: the ceiling here is on the work,
  // and skipping successes would make the ceiling optional for a client that only
  // ever refreshes.
  expect(refreshLimiterOptions.skipSuccessfulRequests).toBeFalsy();
});

it("writes its own bucket, not the login limiter's", async () => {
  await hit();
  const keys = [...counts.keys()];
  expect(keys.length).toBeGreaterThan(0);
  // The literal prefix, not the exported constant: a test that reads the same
  // constant it is checking passes when both are changed to share login's bucket.
  for (const key of keys) expect(key.startsWith("ratelimit:auth-refresh:")).toBe(true);
});

it("lets a burst larger than the gateway's own default through", async () => {
  // 35 is above RATE_LIMIT_REFRESH_MAX's default of 30 at the gateway, so the
  // service can never be the tighter of the two.
  for (let i = 0; i < 35; i += 1) {
    const { res, next } = await hit();
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  }
});

it("stops at its own ceiling, and says so", async () => {
  for (let i = 0; i < 60; i += 1) await hit();

  const { res, next } = await hit();

  expect(next).not.toHaveBeenCalled();
  expect(res.statusCode).toBe(429);
  expect(res.body).toEqual(
    expect.objectContaining({
      success: false,
      message: "Too many session refreshes. Please wait a moment before trying again.",
    }),
  );
});

it("keeps one address's burst out of another address's bucket", async () => {
  for (let i = 0; i < 60; i += 1) await hit("203.0.113.7");
  const blocked = await hit("203.0.113.7");
  expect(blocked.res.statusCode).toBe(429);

  const other = await hit("198.51.100.9");
  expect(other.next).toHaveBeenCalledTimes(1);
  expect(other.res.statusCode).toBe(200);
});

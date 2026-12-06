// Row 191: the Stripe webhook path had no rate limiter at either end. The
// gateway mounts /order/api/create-order itself, ahead of the /order mount that
// carries apiLimiter, so the only public entry to the webhook was unlimited.
//
// The limiter is per IP, which is what makes it safe to put here: Stripe's
// deliveries are counted against Stripe's own addresses, so no browser traffic
// anywhere else on the platform can spend their budget.
const counts = new Map<string, number>();
const mockRedis = {
  incr: jest.fn(async (key: string) => {
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    return next;
  }),
  pexpire: jest.fn(async () => 1),
  pttl: jest.fn(async () => 59_000),
  ttl: jest.fn(async () => 60),
};

jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { createRateLimiter } from "../../apps/api-gateway/src/rate-limiters";

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined, headers: {} as Record<string, string> };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  const set = (name: any, value?: string) => {
    if (typeof name === "object") {
      for (const [k, v] of Object.entries(name)) res.headers[k.toLowerCase()] = String(v);
    } else {
      res.headers[String(name).toLowerCase()] = String(value);
    }
    return res;
  };
  res.set = set;
  res.setHeader = set;
  return res;
};

const makeReq = (ip: string, path = "/order/api/create-order") =>
  ({ ip, path, method: "POST", headers: {}, socket: { remoteAddress: ip } }) as any;

const limiter = createRateLimiter(
  "webhook-test",
  60 * 1000,
  3,
  "Too many webhook deliveries. Stripe will retry.",
);

const call = async (ip: string, path?: string, on: any = limiter) => {
  const req = makeReq(ip, path);
  const res = makeRes();
  const next = jest.fn();
  await on(req, res, next);
  return { res, next };
};

beforeEach(() => {
  counts.clear();
  jest.clearAllMocks();
});

it("allows the ceiling and then answers 429 with the contract every client reads", async () => {
  for (let i = 0; i < 3; i += 1) {
    const { next } = await call("203.0.113.7");
    expect(next).toHaveBeenCalled();
  }

  const { res, next } = await call("203.0.113.7");

  expect(next).not.toHaveBeenCalled();
  expect(res.statusCode).toBe(429);
  expect(res.body).toMatchObject({ status: "error", code: "rate_limited" });
  expect(res.headers["retry-after"]).toBe("60");
});

it("counts each address separately, so one client cannot spend another's budget", async () => {
  for (let i = 0; i < 3; i += 1) await call("203.0.113.7");
  const blocked = await call("203.0.113.7");
  expect(blocked.res.statusCode).toBe(429);

  // A different address - Stripe, in the real system - still gets through.
  const other = await call("198.51.100.9");
  expect(other.res.statusCode).toBe(0);
  expect(other.next).toHaveBeenCalled();
});

it("folds an IPv6 address to its /56, so rotating inside a block does not dodge it", async () => {
  for (let i = 0; i < 3; i += 1) await call("2001:db8:1:2::1");
  const sameBlock = await call("2001:db8:1:2::9");

  expect(sameBlock.res.statusCode).toBe(429);
});

it("counts a request on a mount-stripped path instead of exempting it", async () => {
  // Under app.use("/order/api/create-order", limiter), Express strips the mount,
  // so POST /order/api/create-order/health arrives here as "/health". The webhook
  // limiter is built with no skip list, so that is a counted request rather than
  // an unmetered way into the proxy.
  for (let i = 0; i < 3; i += 1) await call("203.0.113.7", "/health");
  const { res } = await call("203.0.113.7", "/health");

  expect(res.statusCode).toBe(429);
});

it("still exempts the health paths where a limiter is given them", async () => {
  const general = createRateLimiter("general-test", 60 * 1000, 1, "slow down", ["/gateway-health", "/health"]);

  for (let i = 0; i < 5; i += 1) {
    const { next } = await call("203.0.113.7", "/health", general);
    expect(next).toHaveBeenCalled();
  }
});

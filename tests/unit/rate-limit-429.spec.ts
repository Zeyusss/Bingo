// A 429 is the one failure a client is expected to act on: wait, then try again. The
// number it should wait lived in four different places (a body field, a details object, a
// header, nowhere) and only the header was ever read - user-ui parses it at
// utils/axiosInstance.ts:276 and admin-ui at utils/requestManager.ts:326. These are the
// limiters that can be driven without a running service: the two Redis-backed ones are
// mocked, and the in-memory product limiter is called for real.
const mockRedis = {
  incr: jest.fn(),
  pexpire: jest.fn(),
  pttl: jest.fn(),
  ttl: jest.fn(),
};
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

const mockLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => mockLogger }));

import { createRateLimiter as productLimiter } from "../../apps/product-service/src/middleware/rateLimiter";
import { createRateLimiter as orderLimiter } from "../../apps/order-service/src/middleware/rateLimiter";
import { accountAttemptGate } from "../../apps/auth-service/src/middleware/accountAttemptLimiter";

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

const makeReq = (ip = "203.0.113.7", body: any = {}) => ({
  ip,
  body,
  socket: { remoteAddress: ip },
  connection: { remoteAddress: ip },
  get: () => "jest",
});

const expectRateLimited = (res: any) => {
  expect(res.statusCode).toBe(429);
  expect(res.body.status).toBe("error");
  expect(typeof res.body.message).toBe("string");
  expect(res.body.message.length).toBeGreaterThan(0);
  expect(res.body.code).toBe("rate_limited");
  const retryAfter = res.headers["retry-after"];
  expect(retryAfter).toBeDefined();
  // Delta-seconds, which is what both clients parse. An HTTP date would be legal
  // too, but nothing in the tree emits one and one form is easier to keep right.
  expect(Number(retryAfter)).toBeGreaterThan(0);
};

describe("429 answers", () => {
  it("product-service: header carries the wait, body carries the sentence and the code", async () => {
    mockRedis.incr.mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    mockRedis.pexpire.mockResolvedValue(1);
    mockRedis.pttl.mockResolvedValue(45000);
    const limiter = productLimiter({ name: "contract-test", windowMs: 60_000, maxRequests: 1, message: "Slow down." });
    const first = makeRes();
    const next = jest.fn();
    await limiter(makeReq() as any, first, next);
    expect(next).toHaveBeenCalled();

    const limited = makeRes();
    await limiter(makeReq() as any, limited, jest.fn());
    expectRateLimited(limited);
    expect(limited.body.message).toBe("Slow down.");
  });

  it("order-service: the Redis-backed limiter answers the same shape", async () => {
    mockRedis.incr.mockResolvedValue(2);
    mockRedis.pexpire.mockResolvedValue(1);
    mockRedis.pttl.mockResolvedValue(45_000);
    const limiter = orderLimiter({ windowMs: 60_000, maxRequests: 1, message: "Slow down." });

    const limited = makeRes();
    await limiter(makeReq() as any, limited, jest.fn());
    expectRateLimited(limited);
    expect(limited.headers["retry-after"]).toBe("45");
  });

  it("auth-service: the per-account delay answers the same shape", async () => {
    mockRedis.ttl.mockResolvedValue(42);
    const limited = makeRes();
    const next = jest.fn();
    await accountAttemptGate(makeReq("203.0.113.9", { email: "someone@example.com" }) as any, limited, next);
    expectRateLimited(limited);
    expect(limited.headers["retry-after"]).toBe("42");
    expect(next).not.toHaveBeenCalled();
  });
});

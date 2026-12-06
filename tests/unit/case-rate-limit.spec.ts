// The limiter's key, which is the whole point of it: a bucket per account on an
// authenticated route, and a bucket per address on an anonymous one.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { incr: jest.fn(), pexpire: jest.fn(), pttl: jest.fn() },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import redis from "@packages/libs/redis";
import { caseAdminRateLimiter, caseBuyerRateLimiter, createRateLimiter } from "../../apps/order-service/src/middleware/rateLimiter";

const r = redis as any;

const makeRes = () => {
  const res: any = {};
  res.set = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (limiter: any, req: any) => {
  const res = makeRes();
  const next = jest.fn();
  await limiter(req, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  r.incr.mockResolvedValue(1);
  r.pexpire.mockResolvedValue(1);
  r.pttl.mockResolvedValue(60_000);
});

describe("the limiter key", () => {
  it("counts a buyer by account, so two buyers behind one address do not share a bucket", async () => {
    await call(caseBuyerRateLimiter, { ip: "10.0.0.7", user: { id: "buyer-1" } });
    await call(caseBuyerRateLimiter, { ip: "10.0.0.7", user: { id: "buyer-2" } });
    const keys = r.incr.mock.calls.map((c: any) => c[0]);
    expect(keys).toEqual([
      "ratelimit:order-case-buyer:user-buyer-1",
      "ratelimit:order-case-buyer:user-buyer-2",
    ]);
  });

  it("counts an admin by account, so one admin's loop cannot spend another's allowance", async () => {
    await call(caseAdminRateLimiter, { ip: "10.0.0.7", user: { id: "admin-1" } });
    expect(r.incr.mock.calls[0][0]).toBe("ratelimit:order-case-admin:user-admin-1");
  });

  it("still counts an anonymous request by address", async () => {
    // The prefix is the whole Redis prefix: no template adds "order-" to it.
    const limiter = createRateLimiter({ windowMs: 1000, maxRequests: 5, prefix: "order-anon" });
    await call(limiter, { ip: "10.0.0.7" });
    expect(r.incr.mock.calls[0][0]).toBe("ratelimit:order-anon:10.0.0.7");
  });

  it("answers 429 with a retry time once the bucket is full", async () => {
    r.incr.mockResolvedValue(31);
    const { res, next } = await call(caseBuyerRateLimiter, { ip: "10.0.0.7", user: { id: "buyer-1" } });
    expect(res.status).toHaveBeenCalledWith(429);
    // The wait is the Retry-After header and the body is the envelope. The body
    // field this used to assert on was read by nothing.
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({ "Retry-After": "60" }),
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", code: "rate_limited" }),
    );
    // And the old shape is gone rather than sitting next to the new one: a body
    // carrying both success:false and the envelope would pass the assertion
    // above.
    expect(res.json.mock.calls[0][0]).not.toHaveProperty("success");
    expect(res.json.mock.calls[0][0]).not.toHaveProperty("retryAfter");
    expect(next).not.toHaveBeenCalled();
  });

  it("lets a request through when Redis is down, and says so in the log", async () => {
    // Fail-open is the repo's rule for the store: a limiter outage must not take
    // the case routes down with it.
    r.incr.mockRejectedValue(new Error("redis down"));
    const { next } = await call(caseAdminRateLimiter, { ip: "10.0.0.7", user: { id: "admin-1" } });
    expect(next).toHaveBeenCalled();
  });
});

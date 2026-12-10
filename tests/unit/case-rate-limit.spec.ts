// The hand-rolled Redis limiter, `createRateLimiter`, and the key it counts on.
//
// The case limiters themselves are built in routes/order.routes.ts now - the
// buyer's, the seller's and the admin's - because static analysis only recognises
// a limiter constructed in the file that registers the route, and an imported one
// read as no limiter at all. They are driven there, in
// refund-queue-limiter.spec.ts, where the real instances can be imported. What is
// left here is the factory, which the coupon routes still use.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { incr: jest.fn(), pexpire: jest.fn(), pttl: jest.fn() },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import redis from "@packages/libs/redis";
import { createRateLimiter } from "../../apps/order-service/src/middleware/rateLimiter";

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

describe("the limiter factory's key", () => {
  it("counts an anonymous request by address", async () => {
    // The prefix is the whole Redis prefix: no template adds "order-" to it.
    const limiter = createRateLimiter({ windowMs: 1000, maxRequests: 5, prefix: "order-anon" });
    await call(limiter, { ip: "10.0.0.7" });
    expect(r.incr.mock.calls[0][0]).toBe("ratelimit:order-anon:10.0.0.7");
  });

  it("counts a signed-in request by account when the limiter asks for it", async () => {
    const limiter = createRateLimiter({
      windowMs: 1000,
      maxRequests: 5,
      prefix: "order-account",
      byUser: true,
    });
    await call(limiter, { ip: "10.0.0.7", user: { id: "buyer-1" } });
    expect(r.incr.mock.calls[0][0]).toBe("ratelimit:order-account:user-buyer-1");
  });

  it("answers 429 with a retry time once the bucket is full", async () => {
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 5, prefix: "order-full" });
    r.incr.mockResolvedValue(6);
    const { res, next } = await call(limiter, { ip: "10.0.0.7" });
    expect(res.status).toHaveBeenCalledWith(429);
    // The wait is the Retry-After header and the body is the envelope. The body
    // field this used to assert on was read by nothing.
    expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ "Retry-After": "60" }));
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
});

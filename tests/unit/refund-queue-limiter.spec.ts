// The admin case routes and the admin refund queue count on one Redis key, so an
// admin working both spends one allowance rather than one each. The two limiters
// are built in different styles - one through createRateLimiter, one through
// express-rate-limit directly in the routes file so static analysis can see it -
// so the shared prefix, limit and key builder live in ADMIN_CASE_LIMIT and this
// pins them: the case limiter is driven for real, and the routes file is read to
// prove the refund limiter is built from the same constants.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: jest.fn().mockResolvedValue(1),
    pexpire: jest.fn().mockResolvedValue(1),
    pttl: jest.fn().mockResolvedValue(60_000),
    decr: jest.fn().mockResolvedValue(0),
    del: jest.fn().mockResolvedValue(1),
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});

import fs from "fs";
import path from "path";
import redis from "@packages/libs/redis";
import {
  ADMIN_CASE_LIMIT,
  caseAdminRateLimiter,
} from "../../apps/order-service/src/middleware/rateLimiter";

const db = redis as any;
const routes = fs.readFileSync(
  path.join(__dirname, "../../apps/order-service/src/routes/order.routes.ts"),
  "utf8",
);

const admin = { user: { id: "admin-1" }, ip: "10.0.0.9", socket: {}, headers: {} } as any;
const res: any = { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };

describe("the refund queue's limiter", () => {
  it("counts the same admin on the key the case routes count on", async () => {
    // What the case limiter actually writes, for real.
    await caseAdminRateLimiter(admin, res, jest.fn());
    const caseKey = db.incr.mock.calls[0]?.[0];

    expect(ADMIN_CASE_LIMIT.key(admin)).toBe("user-admin-1");
    // The hand-rolled limiter builds `ratelimit:order-<name>:<key>` and the
    // express-rate-limit store builds `ratelimit:<prefix>:<key>`, so the shared
    // bucket rests on the case limiter's name ("case-admin") completing the
    // "order-" the template adds. This pins the resulting key, and that the
    // refund limiter is built from the same prefix and key function.
    expect(caseKey).toBe(`ratelimit:${ADMIN_CASE_LIMIT.prefix}:user-admin-1`);
    expect(`ratelimit:${ADMIN_CASE_LIMIT.prefix}:${ADMIN_CASE_LIMIT.key(admin)}`).toBe(caseKey);
    expect(routes).toContain("new RedisRateLimitStore(ADMIN_CASE_LIMIT.prefix)");
    expect(routes).toContain("keyGenerator: ADMIN_CASE_LIMIT.key");
  });

  it("keeps one admin's allowance off another's", () => {
    expect(ADMIN_CASE_LIMIT.key({ user: { id: "admin-2" }, ip: "10.0.0.9" })).toBe("user-admin-2");
  });

  it("is built in the routes file, where the scanner can see it", () => {
    // CodeQL's rule only recognises a limiter constructed in the file that
    // registers the route; importing the instance read as no limiter at all and
    // both routes were flagged while carrying one.
    expect(routes).toMatch(/const refundQueueAdminRateLimiter = rateLimit\(\{/);
    expect(routes).toContain("express-rate-limit");
    for (const routePath of ["/admin-refunds-needing-attention", "/admin-settle-refund/:orderId"]) {
      const at = routes.indexOf(routePath);
      expect(at).toBeGreaterThan(-1);
      const chain = routes.slice(at, routes.indexOf(");", at));
      expect(chain).toMatch(/isAuthenticated,[\s\S]*isAdmin,[\s\S]*refundQueueAdminRateLimiter/);
    }
  });

  it("answers in the queue's own words, not the case routes'", () => {
    expect(routes).toMatch(/Too many refund queue requests/);
    expect(routes).not.toMatch(/Too many case actions/);
  });
});

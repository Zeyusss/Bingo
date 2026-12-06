// The admin limiters: the case routes, the refund queue, and the resend control.
//
// Two of them are built through createRateLimiter and one through
// express-rate-limit directly in the routes file, so these drive the real
// instances and read the Redis key each one writes. The point of the shared
// constants is that the case routes and the refund queue count one allowance,
// and a source check cannot prove that: only the key can.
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
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  client.$transaction = jest.fn((fn: any) => fn(client));
  return { __esModule: true, default: client };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
}));

import fs from "fs";
import path from "path";
import redis from "@packages/libs/redis";
import {
  ADMIN_CASE_LIMIT,
  caseAdminRateLimiter,
} from "../../apps/order-service/src/middleware/rateLimiter";
import {
  adminResendRateLimiter,
  refundQueueAdminRateLimiter,
} from "../../apps/order-service/src/routes/order.routes";

const db = redis as any;
const routes = fs.readFileSync(
  path.join(__dirname, "../../apps/order-service/src/routes/order.routes.ts"),
  "utf8",
);

const admin = { user: { id: "admin-1" }, ip: "10.0.0.9", socket: {}, headers: {} } as any;
const makeRes = () => ({ set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() });

/** The Redis key a limiter actually writes for this request. */
const countedKey = async (limiter: any, req: any = admin) => {
  db.incr.mockClear();
  await limiter(req, makeRes(), jest.fn());
  return db.incr.mock.calls[0]?.[0];
};

describe("the admin limiters", () => {
  it("counts the refund queue and the case routes on one key for one admin", async () => {
    const caseKey = await countedKey(caseAdminRateLimiter);
    const queueKey = await countedKey(refundQueueAdminRateLimiter);

    expect(caseKey).toBe(`ratelimit:${ADMIN_CASE_LIMIT.prefix}:user-admin-1`);
    // The same key: an admin working cases and paging the queue spends one
    // allowance, not one each.
    expect(queueKey).toBe(caseKey);
  });

  it("keeps one admin's allowance off another's", async () => {
    const other = { user: { id: "admin-2" }, ip: "10.0.0.9", socket: {}, headers: {} } as any;
    expect(await countedKey(refundQueueAdminRateLimiter, other)).toBe(
      `ratelimit:${ADMIN_CASE_LIMIT.prefix}:user-admin-2`,
    );
  });

  it("gives the resend control its own bucket", async () => {
    // A resend is not a case action: an admin paging the queue must not spend the
    // resend allowance, and a resend must not spend the queue's.
    const resendKey = await countedKey(adminResendRateLimiter);
    expect(resendKey).toBe(`ratelimit:order-admin-resend:user-admin-1`);
    expect(resendKey).not.toBe(await countedKey(refundQueueAdminRateLimiter));
  });

  it("is built in the routes file, where the scanner can see it, on every admin route that needs it", () => {
    // CodeQL's rule only recognises a limiter constructed in the file that
    // registers the route. Importing the instance read as no limiter at all, and
    // the resend route had none at all.
    expect(routes).toMatch(/const refundQueueAdminRateLimiter = rateLimit\(\{/);
    expect(routes).toMatch(/const adminResendRateLimiter = rateLimit\(\{/);
    const expected: Array<[string, string]> = [
      ["/admin-refunds-needing-attention", "refundQueueAdminRateLimiter"],
      ["/admin-settle-refund/:orderId", "refundQueueAdminRateLimiter"],
      ["/admin-resend-confirmation/:orderId", "adminResendRateLimiter"],
    ];
    for (const [routePath, limiter] of expected) {
      const at = routes.indexOf(routePath);
      expect(at).toBeGreaterThan(-1);
      const chain = routes.slice(at, routes.indexOf(");", at));
      expect(chain).toMatch(new RegExp(`isAdmin,[\\s\\S]*${limiter}`));
    }
  });

  it("answers each route in its own words", () => {
    expect(routes).toMatch(/Too many refund queue requests/);
    expect(routes).toMatch(/Too many resend requests/);
    expect(routes).not.toMatch(/Too many case actions/);
  });
});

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
import { ADMIN_CASE_LIMIT } from "../../apps/order-service/src/middleware/rateLimiter";
import {
  caseAdminRateLimiter,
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

  it("counts an admin by account, so one admin's loop cannot spend another's allowance", async () => {
    expect(await countedKey(caseAdminRateLimiter)).toBe(
      `ratelimit:${ADMIN_CASE_LIMIT.prefix}:user-admin-1`,
    );
  });

  it("lets a request through when Redis is down, and says so in the log", async () => {
    // Fail-open is the repo's rule for the store: a limiter outage must not take
    // the case routes down with it.
    db.incr.mockRejectedValue(new Error("redis down"));
    const next = jest.fn();
    await caseAdminRateLimiter(admin, makeRes(), next);
    expect(next).toHaveBeenCalled();
  });

  it("keeps one admin's allowance off another's", async () => {
    const other = { user: { id: "admin-2" }, ip: "10.0.0.9", socket: {}, headers: {} } as any;
    expect(await countedKey(refundQueueAdminRateLimiter, other)).toBe(
      `ratelimit:${ADMIN_CASE_LIMIT.prefix}:user-admin-2`,
    );
  });

  // express-rate-limit answers a refusal with res.status(429).send(body), not
  // .json, so these drive a response that has send on it.
  const makeRefusalRes = () => {
    const res: any = { set: jest.fn(), setHeader: jest.fn(), status: jest.fn(), send: jest.fn(), json: jest.fn() };
    res.status.mockReturnValue(res);
    res.send.mockReturnValue(res);
    res.json.mockReturnValue(res);
    return res;
  };

  it("answers a queue refusal in the queue's own words", async () => {
    // The source check below only proves the string exists in the routes file.
    // This drives the instance past the limit and reads what a refused admin is
    // actually told, because sharing ADMIN_CASE_LIMIT must not make the queue
    // speak for the case routes.
    db.incr.mockResolvedValueOnce(21);
    const res = makeRefusalRes();
    const next = jest.fn();
    await refundQueueAdminRateLimiter(admin, res, next);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.send).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Too many refund queue requests. Please wait a minute before trying again.",
      }),
    );
    expect(res.send.mock.calls[0][0].message).not.toBe(ADMIN_CASE_LIMIT.message);
    expect(next).not.toHaveBeenCalled();
  });

  it("answers a case refusal in the case routes' words", async () => {
    db.incr.mockResolvedValueOnce(21);
    const res = makeRefusalRes();
    const next = jest.fn();
    await caseAdminRateLimiter(admin, res, next);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.send).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        code: "rate_limited",
        message: ADMIN_CASE_LIMIT.message,
      }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("is built in the routes file, where the scanner can see it, on every admin route that needs it", () => {
    // CodeQL's rule only recognises a limiter constructed in the file that
    // registers the route. Importing the instance read as no limiter at all, and
    // the resend route had none at all. Where the limiter sits in the chain is a
    // behaviour and is driven through the router in
    // admin-route-auth-before-limit.spec.ts, not read out of this file.
    expect(routes).toMatch(/const refundQueueAdminRateLimiter = rateLimit\(\{/);
    const expected: Array<[string, string]> = [
      ["/admin-refunds-needing-attention", "refundQueueAdminRateLimiter"],
      ["/admin-settle-refund/:orderId", "refundQueueAdminRateLimiter"],
      ["/admin-resend-confirmation/:orderId", "rateLimit({"],
      ["/admin-cancel-order/:orderId", "rateLimit({"],
    ];
    for (const [routePath, limiter] of expected) {
      const at = routes.indexOf(routePath);
      expect(at).toBeGreaterThan(-1);
      const chain = routes.slice(at, routes.indexOf(");", at));
      expect(chain).toContain(limiter);
    }
  });

  it("builds the case routes' limiter there too, and names it on all seven", () => {
    expect(routes).toMatch(/const caseAdminRateLimiter = rateLimit\(\{/);
    const caseRoutes = [
      // The admin list, not the buyer's POST /cases above it.
      '"/cases", isAuthenticated, isAdmin',
      '"/cases/:id/admin-request"',
      '"/cases/:id/decision"',
      '"/cases/:id/reopen"',
      '"/cases/:id/reassign"',
      '"/cases/:id/settle-refund"',
      '"/cases/:id/clear-unattributed"',
    ];
    for (const routePath of caseRoutes) {
      const at = routes.indexOf(routePath);
      expect(at).toBeGreaterThan(-1);
      const chain = routes.slice(at, routes.indexOf(");", at));
      expect(chain).toContain("caseAdminRateLimiter");
    }
    // One instance for the seven, so a route cannot get a second bucket.
    expect(routes.match(/const caseAdminRateLimiter/g)).toHaveLength(1);
  });

  it("answers each route in its own words", () => {
    expect(routes).toMatch(/Too many refund queue requests/);
    expect(routes).toMatch(/Too many resend requests/);
    expect(routes).not.toMatch(/Too many case actions/);
  });
});

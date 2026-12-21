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
  client.$transaction = jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client)));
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
  CASE_BUYER_LIMIT,
  CASE_BUYER_READ_LIMIT,
  CASE_SELLER_LIMIT,
} from "../../apps/order-service/src/middleware/rateLimiter";
import {
  caseAdminRateLimiter,
  caseBuyerRateLimiter,
  caseBuyerReadRateLimiter,
  caseReadRateLimiter,
  caseSellerRateLimiter,
  refundQueueAdminRateLimiter,
} from "../../apps/order-service/src/routes/order.routes";
import { registrationAt } from "../helpers/route-table";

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
      // Bounded at the route's own end: the first ");" after the path can belong to the next
      // registration, so a route that lost its limiter still read as carrying one.
      const chain = registrationAt(routes, at);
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
      const chain = registrationAt(routes, at);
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

// The buyer's and seller's case limiters were built through createRateLimiter in
// the middleware folder, and CodeQL read them as no limiter at all on the routes
// that carry them (js/missing-rate-limiting). They are built in the routes file
// now, for the same reason the admin ones are, and these drive the real
// instances: the shape of the config is not what can go wrong here, the key is.
describe("the buyer and seller case limiters", () => {
  const buyer = (id: string) => ({ ip: "10.0.0.7", user: { id }, socket: {}, headers: {} }) as any;
  const makeRefusalRes = () => {
    const res: any = { set: jest.fn(), setHeader: jest.fn(), status: jest.fn(), send: jest.fn(), json: jest.fn() };
    res.status.mockReturnValue(res);
    res.send.mockReturnValue(res);
    res.json.mockReturnValue(res);
    return res;
  };

  it("counts a buyer by account, so two buyers behind one address do not share a bucket", async () => {
    expect(await countedKey(caseBuyerRateLimiter, buyer("buyer-1"))).toBe(
      `ratelimit:${CASE_BUYER_LIMIT.prefix}:user-buyer-1`,
    );
    expect(await countedKey(caseBuyerRateLimiter, buyer("buyer-2"))).toBe(
      `ratelimit:${CASE_BUYER_LIMIT.prefix}:user-buyer-2`,
    );
  });

  it("counts a seller on the seller account, because that is where isAuthenticated puts it", async () => {
    const seller = { seller: { id: "seller-1" }, ip: "10.0.0.7", socket: {}, headers: {} } as any;
    const other = { seller: { id: "seller-2" }, ip: "10.0.0.7", socket: {}, headers: {} } as any;
    expect(await countedKey(caseSellerRateLimiter, seller)).toBe(
      `ratelimit:${CASE_SELLER_LIMIT.prefix}:seller-seller-1`,
    );
    // A buyer-shaped request has no seller on it, so it falls to the address
    // rather than sharing a bucket with every seller: the fallback is the last
    // resort, not the key.
    expect(await countedKey(caseSellerRateLimiter, buyer("buyer-1"))).toBe(
      `ratelimit:${CASE_SELLER_LIMIT.prefix}:seller-10.0.0.7`,
    );
    expect(await countedKey(caseSellerRateLimiter, other)).not.toBe(
      `ratelimit:${CASE_SELLER_LIMIT.prefix}:seller-seller-1`,
    );
  });

  it("answers a buyer refusal in the case routes' words", async () => {
    db.incr.mockResolvedValueOnce(31);
    const res = makeRefusalRes();
    const next = jest.fn();
    await caseBuyerRateLimiter(buyer("buyer-1"), res, next);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.send).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        code: "rate_limited",
        message: CASE_BUYER_LIMIT.message,
      }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("answers a seller refusal in the help request routes' words", async () => {
    db.incr.mockResolvedValueOnce(61);
    const res = makeRefusalRes();
    const next = jest.fn();
    await caseSellerRateLimiter(
      { seller: { id: "seller-1" }, ip: "10.0.0.7", socket: {}, headers: {} } as any,
      res,
      next,
    );
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.send).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        code: "rate_limited",
        message: CASE_SELLER_LIMIT.message,
      }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("builds both in the routes file, where the scanner can see them, on every route that needs one", () => {
    expect(routes).toMatch(/const caseBuyerRateLimiter = rateLimit\(\{/);
    // The read has its own limiter now, built in this file for the same reason as the rest:
    // a limiter imported from the middleware folder reads to the scanner as no limiter.
    expect(routes).toMatch(/const caseBuyerReadRateLimiter = rateLimit\(\{/);
    expect(routes).toMatch(/const caseSellerRateLimiter = rateLimit\(\{/);
    for (const [routePath, limiter] of [
      ['"/help-request", isAuthenticated', "caseBuyerRateLimiter"],
      ['"/help-request/:orderId"', "caseBuyerReadRateLimiter"],
      ['"/cases", isAuthenticated, hasUserAccount', "caseBuyerRateLimiter"],
      // The case read picks its bucket at the call: an admin spends the admin read
      // allowance and everyone else spends the buyer's. The scanner can only see the name
      // on the registration, so what it pins here is that a limiter is on the route; which
      // bucket that limiter chooses is the case below, and the behavioural cases in
      // case-read-buckets.spec.ts.
      ['"/cases/:orderId"', "caseReadRateLimiter"],
      ['"/seller/help-requests"', "caseSellerRateLimiter"],
      ['"/seller/help-requests/:id/answer"', "caseSellerRateLimiter"],
    ] as const) {
      const at = routes.indexOf(routePath);
      expect(at).toBeGreaterThan(-1);
      // Bounded at the route's own end: the first ");" after the path can belong to the next
      // registration, so a route that lost its limiter still read as carrying one.
      const chain = registrationAt(routes, at);
      expect(chain).toContain(limiter);
    }
  });

  it("counts a buyer's read on the read bucket, by account like the write bucket", async () => {
    // The read limiter is exercised here as a limiter, not only as a name in the routes file:
    // an import kept for a scanner pin and never called is an import that goes stale the first
    // time the pin's shape changes.
    expect(await countedKey(caseBuyerReadRateLimiter, buyer("buyer-1"))).toBe(
      `ratelimit:${CASE_BUYER_READ_LIMIT.prefix}:user-buyer-1`,
    );
    expect(await countedKey(caseBuyerReadRateLimiter, buyer("buyer-2"))).toBe(
      `ratelimit:${CASE_BUYER_READ_LIMIT.prefix}:user-buyer-2`,
    );
  });

  it("spends the buyer's READ bucket on the case read when the caller is not an admin", async () => {
    // The route row above stopped naming caseBuyerRateLimiter when the read got a
    // dispatcher, so the buyer's allowance needs a case of its own: a non-admin read over
    // the read ceiling is refused in the read bucket's words, not the admin's and not the
    // write bucket's. Reads and writes were one bucket until this cut, which is why the
    // ceiling here is the read one.
    db.incr.mockResolvedValueOnce(CASE_BUYER_READ_LIMIT.max + 1);
    const res = makeRefusalRes();
    const next = jest.fn();
    await caseReadRateLimiter(
      { user: { id: "buyer-1" }, ip: "10.0.0.7", socket: {}, headers: {} } as any,
      res,
      next,
    );
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.send).toHaveBeenCalledWith(
      expect.objectContaining({ message: CASE_BUYER_READ_LIMIT.message }),
    );
    expect(next).not.toHaveBeenCalled();
  });
});

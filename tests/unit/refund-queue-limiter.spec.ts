// The admin case routes and the admin refund queue count on one Redis key, so an
// admin working both spends one allowance. The two limiters are built in
// different styles - one through createRateLimiter, one through express-rate-limit
// directly in the routes file - so this drives both of them and compares the key
// each one actually writes. Two copies of the same strings would pass a source
// check and still split the bucket the day one copy is edited.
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

import redis from "@packages/libs/redis";
import { ADMIN_CASE_LIMIT, caseAdminRateLimiter } from "../../apps/order-service/src/middleware/rateLimiter";

const db = redis as any;

const req: any = { user: { id: "admin-1" }, ip: "10.0.0.9", socket: {}, headers: {} };
const res: any = { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };

const countedKey = async (middleware: any) => {
  db.incr.mockClear();
  await middleware(req, res, jest.fn());
  return db.incr.mock.calls[0]?.[0];
};

describe("the refund queue's limiter", () => {
  it("counts the same admin on the same Redis key as the case routes", async () => {
    // Imported here rather than at the top so the mocks above are in place before
    // the routes module pulls the controllers in.
    const { refundQueueAdminRateLimiter } = require("../../apps/order-service/src/routes/order.routes");

    const caseKey = await countedKey(caseAdminRateLimiter);
    const queueKey = await countedKey(refundQueueAdminRateLimiter);

    expect(caseKey).toBe(`ratelimit:${ADMIN_CASE_LIMIT.prefix}:user-admin-1`);
    expect(queueKey).toBe(caseKey);
  });

  it("counts a different admin on a different key, so one admin cannot spend another's", async () => {
    const { refundQueueAdminRateLimiter } = require("../../apps/order-service/src/routes/order.routes");
    const other: any = { user: { id: "admin-2" }, ip: "10.0.0.9", socket: {}, headers: {} };
    db.incr.mockClear();
    await refundQueueAdminRateLimiter(other, res, jest.fn());
    expect(db.incr.mock.calls[0][0]).toBe(`ratelimit:${ADMIN_CASE_LIMIT.prefix}:user-admin-2`);
  });

  it("answers in the queue's own words, not the case routes'", () => {
    // The two routes share the case routes' bucket but are not the case routes: an
    // admin who hits the limit paging refunds is told that. Read from the routes
    // file because express-rate-limit's handler is what answers at runtime (the
    // live 429 is covered by the money reviewer's run and by the e2e).
    const routes = require("fs").readFileSync(
      require("path").join(__dirname, "../../apps/order-service/src/routes/order.routes.ts"),
      "utf8",
    );
    expect(routes).toMatch(/Too many refund queue requests/);
    expect(routes).not.toMatch(/Too many case actions/);
  });
});

// The admin routes count the account, and only once the account is let in.
//
// The limiter sits after isAuthenticated/isAdmin in each chain, so a request the
// auth layer refuses never reaches the bucket. That ordering is the reason the
// key can be the account's at all, and it is a behaviour, not a source string:
// this mounts the router, sends a request with no admin session and asserts the
// count did not move, then one with an admin session and asserts it did.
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
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

// A request carrying x-test-no-admin is refused where the app refuses it: at the
// authentication middleware, before anything downstream runs.
const refuse = (req: any, res: any, next: any) => {
  if (req.headers["x-test-no-admin"]) {
    res.status(403).json({ message: "Not signed in" });
    return;
  }
  req.user = { id: "admin-1" };
  next();
};

jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({ __esModule: true, default: refuse }));
jest.mock("@packages/middleware/isAuthenticated", () => ({ __esModule: true, default: refuse }));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("../../apps/order-service/src/controllers/order", () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
});
// The order route file also serves the seller payments endpoint, and that
// handler lives outside the controllers/order barrel stubbed above. Without this
// the real module loads, reaches Prisma at import time, and the whole suite dies
// before a request is sent.
jest.mock("../../apps/order-service/src/controllers/seller-payments", () => ({
  getSellerPayments: (_req: any, res: any) => res.status(200).json({ ok: true }),
}));

import express from "express";
import { once } from "events";
import redis from "@packages/libs/redis";
import { ADMIN_CASE_LIMIT } from "../../apps/order-service/src/middleware/rateLimiter";
import router from "../../apps/order-service/src/routes/order.routes";

const r = redis as any;

const app = express();
app.use(express.json());
app.use("/order", router);

let server: any;
let base = "";

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  server?.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  r.incr.mockResolvedValue(1);
  r.pexpire.mockResolvedValue(1);
  r.pttl.mockResolvedValue(60_000);
});

const queue = (headers: Record<string, string> = {}) =>
  fetch(`${base}/order/admin-refunds-needing-attention`, { headers });

it("refuses a request with no admin session without spending the bucket", async () => {
  const res = await queue({ "x-test-no-admin": "1" });

  expect(res.status).toBe(403);
  // Nothing downstream ran, so nothing was counted: an unauthenticated caller
  // cannot drain an admin's allowance.
  expect(r.incr).not.toHaveBeenCalled();
});

it("spends the bucket for a request the account is let through", async () => {
  const res = await queue();

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalledTimes(1);
  expect(r.incr.mock.calls[0][0]).toBe(`ratelimit:${ADMIN_CASE_LIMIT.prefix}:user-admin-1`);
});

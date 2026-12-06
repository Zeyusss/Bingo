// The payments read's limiter, driven through the route itself.
//
// Static analysis read this route as "authorization but not rate-limited" (a
// CodeQL alert on the new registration), so the point of this file is what a
// request actually does: the router is mounted and real requests go through it,
// and the Redis key the bucket counts on is asserted, not inferred from the
// registration's shape.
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
// The route sits behind these, and the limiter keys on the account they put on
// the request, so they pass through with a seller already signed in.
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "seller-1" };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "seller-1" };
    next();
  },
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("../../apps/order-service/src/controllers/order", () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
});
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

const read = () => fetch(`${base}/order/get-seller-payments?page=1&limit=10`);

it("counts the payments read on its own bucket, keyed by the seller", async () => {
  const res = await read();

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalled();
  expect(r.incr.mock.calls[0][0]).toBe("ratelimit:order-seller-payments:user-seller-1");
  // Its own bucket: nothing the case routes, the refund queue or the order list
  // count, and no shared allowance with the admin screens.
  expect(r.incr.mock.calls[0][0]).not.toContain(ADMIN_CASE_LIMIT.prefix);
});

it("refuses the read once the allowance is spent, in its own words", async () => {
  r.incr.mockResolvedValue(61);

  const res = await read();

  expect(res.status).toBe(429);
  const body = await res.json();
  expect(body.message).toMatch(/Too many payments refreshes/);
  expect(body.message).not.toMatch(/case actions|refund queue|resend requests/);
});

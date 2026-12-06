// The resend control's limiter, driven through the route itself.
//
// The limiter is a literal rateLimit({...}) inside the registration rather than a
// const above it, so there is no instance to import. This mounts the router and
// sends real requests through it: the Redis key the limiter counted on, and the
// 429 an admin gets once the allowance is spent, are what the route actually does.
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
// the request, so they pass through with an admin already signed in.
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "admin-1" };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "admin-1" };
    next();
  },
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));
// The controllers are not what this test is about; any of them answers 200.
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

const resend = () => fetch(`${base}/order/admin-resend-confirmation/order-1`, { method: "POST" });

it("counts the resend control on its own bucket, keyed by the admin", async () => {
  const res = await resend();

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalled();
  expect(r.incr.mock.calls[0][0]).toBe("ratelimit:order-admin-resend:user-admin-1");
  // Its own bucket: nothing the case routes or the refund queue count.
  expect(r.incr.mock.calls[0][0]).not.toContain(ADMIN_CASE_LIMIT.prefix);
});

it("refuses the request once the allowance is spent, in its own words", async () => {
  r.incr.mockResolvedValue(ADMIN_CASE_LIMIT.max + 1);

  const res = await resend();

  expect(res.status).toBe(429);
  const body = await res.json();
  expect(body.message).toMatch(/Too many resend requests/);
  // Not the case routes' or the refund queue's sentence.
  expect(body.message).not.toMatch(/case actions|refund queue/);
});

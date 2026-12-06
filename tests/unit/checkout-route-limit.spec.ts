// The checkout routes' limiter, driven through the router itself.
//
// Static analysis reports js/missing-rate-limiting on three of the four checkout
// routes even though each registration carries paymentRoutesRateLimiter, so the
// point of this file is to show what a request actually does rather than what
// the registration looks like: the router is mounted on a real server, real
// requests are sent through it, and the Redis key each one counts on is read
// back. A route whose limiter is missing, or which counts on a bucket of its
// own, fails here.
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
// The limiter keys on the account these put on the request, so they pass
// through with a buyer already signed in.
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "buyer-1" };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "buyer-1" };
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
// the real module loads, reaches Prisma at import time, and the suite dies
// before a request is sent.
jest.mock("../../apps/order-service/src/controllers/seller-payments", () => ({
  getSellerPayments: (_req: any, res: any) => res.status(200).json({ ok: true }),
}));

import express from "express";
import { once } from "events";
import redis from "@packages/libs/redis";
import router, { PAYMENT_ROUTES_LIMIT_MAX } from "../../apps/order-service/src/routes/order.routes";

const r = redis as any;

// The one key all four routes must count on: the checkout bucket, keyed by the
// signed-in account.
const CHECKOUT_KEY = "ratelimit:order-payment:user-buyer-1";
const ALLOWANCE = PAYMENT_ROUTES_LIMIT_MAX;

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

const routes: Array<[string, () => Promise<Response>]> = [
  [
    "create-payment-intent",
    () =>
      fetch(`${base}/order/create-payment-intent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "507f1f77bcf86cd799439011" }),
      }),
  ],
  [
    "create-payment-session",
    () =>
      fetch(`${base}/order/create-payment-session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "507f1f77bcf86cd799439011" }),
      }),
  ],
  [
    "verify-payment-session",
    () => fetch(`${base}/order/verify-payment-session?session_id=cs_test_1`),
  ],
  [
    "confirm-cod-order",
    () =>
      fetch(`${base}/order/confirm-cod-order`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "507f1f77bcf86cd799439011" }),
      }),
  ],
];

describe.each(routes)("%s", (name, call) => {
  it("counts the request on the checkout bucket, keyed by the account", async () => {
    const res = await call();

    expect(res.status).toBe(200);
    expect(r.incr).toHaveBeenCalledWith(CHECKOUT_KEY);
  });

  it("refuses the request once the allowance is spent, in the checkout's words", async () => {
    r.incr.mockResolvedValue(ALLOWANCE + 1);

    const res = await call();

    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.message).toMatch(/Too many payment attempts/);
    // Its own bucket's words: not the case routes', the refund queue's or the
    // coupon route's.
    expect(body.message).not.toMatch(/case actions|refund queue|resend requests|coupon/);
    // The 429 is the limiter's, not a controller's: the bucket was still the one
    // it counts on.
    expect(r.incr).toHaveBeenCalledWith(CHECKOUT_KEY);
  });
});

it("spends one allowance across the four routes, not one each", async () => {
  for (const [, call] of routes) {
    const res = await call();
    expect(res.status).toBe(200);
  }

  const keys = r.incr.mock.calls.map((c: any[]) => c[0]);
  expect(keys).toHaveLength(routes.length);
  expect(new Set(keys)).toEqual(new Set([CHECKOUT_KEY]));
});

// The cap is configurable so an environment can lift it, and that must not be a
// way to weaken production by accident: the default is pinned here, and the
// threshold below is driven with a real counter rather than a mocked answer, so
// the number the routes actually refuse at is the number this file asserts.
it("keeps twenty as the production default when nothing overrides it", () => {
  expect(process.env.RATE_LIMIT_ORDER_PAYMENT_MAX).toBeUndefined();
  expect(PAYMENT_ROUTES_LIMIT_MAX).toBe(20);
});

it("lets exactly twenty through on one bucket and refuses the twenty-first", async () => {
  const hits = new Map<string, number>();
  r.incr.mockImplementation(async (key: string) => {
    const next = (hits.get(key) ?? 0) + 1;
    hits.set(key, next);
    return next;
  });

  const pay = () =>
    fetch(`${base}/order/create-payment-session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "507f1f77bcf86cd799439011" }),
    });

  for (let i = 1; i <= PAYMENT_ROUTES_LIMIT_MAX; i += 1) {
    const res = await pay();
    expect(res.status).toBe(200);
  }

  const refused = await pay();
  expect(refused.status).toBe(429);
  const body = await refused.json();
  expect(body.message).toMatch(/Too many payment attempts/);
});

it("follows an environment override, which is how the browser flows lift it", () => {
  process.env.RATE_LIMIT_ORDER_PAYMENT_MAX = "7";
  try {
    jest.isolateModules(() => {
      const fresh = require("../../apps/order-service/src/routes/order.routes");
      expect(fresh.PAYMENT_ROUTES_LIMIT_MAX).toBe(7);
    });
  } finally {
    delete process.env.RATE_LIMIT_ORDER_PAYMENT_MAX;
  }
});

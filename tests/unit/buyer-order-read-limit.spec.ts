// The buyer order reads' limiter, driven through the router itself.
//
// CodeQL reported js/missing-rate-limiting on these two routes when the
// closed-account allowance changed their registrations. The gap was older than
// that change, but it sits on the two routes a closed account can now reach, so
// it is closed here rather than dismissed. The point of this file is what a
// request actually does: the router is mounted on a real server, real requests
// are sent through it, and the Redis key each one counts on is read back.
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

import express from "express";
import { once } from "events";
import redis from "@packages/libs/redis";
import router from "../../apps/order-service/src/routes/order.routes";

const r = redis as any;

// The one key both routes must count on: the buyer reads bucket, keyed by the
// signed-in account rather than the address.
const BUCKET = "ratelimit:order-buyer-reads:user-buyer-1";
const ALLOWANCE = 60;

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
  ["get-user-orders", () => fetch(`${base}/order/get-user-orders`)],
  [
    "get-order-details",
    () => fetch(`${base}/order/get-order-details/507f1f77bcf86cd799439011`),
  ],
];

describe.each(routes)("%s", (name, call) => {
  it("counts the request on the buyer reads bucket, keyed by the account", async () => {
    const res = await call();

    expect(res.status).toBe(200);
    expect(r.incr).toHaveBeenCalledWith(BUCKET);
  });

  it("refuses the request once the allowance is spent, in its own words", async () => {
    r.incr.mockResolvedValue(ALLOWANCE + 1);

    const res = await call();

    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.message).toMatch(/Too many order page loads/);
    // Its own bucket's words: not the checkout routes', the case routes', the
    // refund queue's or the coupon route's.
    expect(body.message).not.toMatch(
      /payment attempts|case actions|refund queue|resend requests|coupon|payments refreshes/,
    );
    // The 429 is the limiter's, not a controller's: the bucket was still the one
    // it counts on.
    expect(r.incr).toHaveBeenCalledWith(BUCKET);
  });
});

it("spends one allowance across the two routes, not one each", async () => {
  for (const [, call] of routes) {
    const res = await call();
    expect(res.status).toBe(200);
  }

  const keys = r.incr.mock.calls.map((c: any[]) => c[0]);
  expect(keys).toHaveLength(routes.length);
  expect(new Set(keys)).toEqual(new Set([BUCKET]));
});

it("lets exactly sixty through on one bucket and refuses the sixty-first", async () => {
  const hits = new Map<string, number>();
  r.incr.mockImplementation(async (key: string) => {
    const next = (hits.get(key) ?? 0) + 1;
    hits.set(key, next);
    return next;
  });

  const open = () => fetch(`${base}/order/get-user-orders`);

  for (let i = 1; i <= ALLOWANCE; i += 1) {
    const res = await open();
    expect(res.status).toBe(200);
  }

  const refused = await open();
  expect(refused.status).toBe(429);
  const body = await refused.json();
  expect(body.message).toMatch(/Too many order page loads/);
});

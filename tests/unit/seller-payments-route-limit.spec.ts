// The payments read's limiter, driven through the route itself.
//
// Static analysis read this route as "authorization but not rate-limited" (a
// CodeQL alert on the new registration), so the point of this file is what a
// request actually does: the router is mounted and real requests go through it,
// and the Redis key the bucket counts on is asserted, not inferred from the
// registration's shape.
//
// The guards are faked to put the identity where the real ones put it. That is
// the whole point of the seller cases below: a seller's token lands on
// req.seller, never on req.user (packages/middleware/isAuthenticated.ts:262-263),
// and this file used to fake the guard as `req.user = { id: "seller-1" }` - a
// shape the real guard never produces. The limiter keyed on req.user then fell
// through to the client address for every seller, and the test passed because
// the fake had put the seller somewhere the route would never find it.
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
// The two guards, putting the account where the real ones do: a seller on
// req.seller. The headers let one test drive two different sellers from one
// address, which is the case the key has to tell apart.
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    const id = req.headers["x-test-seller"];
    if (id && id !== "none") req.seller = { id };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    const id = req.headers["x-test-seller"];
    if (id && id !== "none") req.seller = { id };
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

import express from "express";
import { once } from "events";
import redis from "@packages/libs/redis";
import { ADMIN_CASE_LIMIT } from "../../apps/order-service/src/middleware/rateLimiter";
import router from "../../apps/order-service/src/routes/order.routes";

const r = redis as any;

const app = express();
// The address each test asks for arrives as X-Forwarded-For, so req.ip is the
// one the case means without writing to a getter-only property.
app.set("trust proxy", true);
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

const read = (seller: string, ip: string) =>
  fetch(`${base}/order/get-seller-payments?page=1&limit=10`, {
    headers: { "x-test-seller": seller, "x-forwarded-for": ip },
  });

it("counts the payments read on its own bucket, keyed by the seller", async () => {
  const res = await read("seller-1", "203.0.113.9");

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalled();
  expect(r.incr.mock.calls[0][0]).toBe("ratelimit:order-seller-payments:seller-seller-1");
  // Its own bucket: nothing the case routes, the refund queue or the order list
  // count, and no shared allowance with the admin screens.
  expect(r.incr.mock.calls[0][0]).not.toContain(ADMIN_CASE_LIMIT.prefix);
});

it("gives two sellers behind one address their own buckets", async () => {
  // The defect: keyed on req.user, a seller never matched and both of these
  // counted on the address, so the second seller spent the first one's
  // allowance and a seller could reset theirs by changing network.
  await read("seller-1", "203.0.113.9");
  await read("seller-2", "203.0.113.9");

  const keys = r.incr.mock.calls.map((call: any[]) => call[0]);
  expect(keys).toEqual([
    "ratelimit:order-seller-payments:seller-seller-1",
    "ratelimit:order-seller-payments:seller-seller-2",
  ]);
});

it("keeps the seller's bucket when the address changes", async () => {
  await read("seller-1", "203.0.113.9");
  await read("seller-1", "198.51.100.4");

  const keys = r.incr.mock.calls.map((call: any[]) => call[0]);
  expect(keys[0]).toBe(keys[1]);
});

it("the limiter's own address fallback: produces a key, and does not throw, with no seller", async () => {
  // This drives the limiter alone, not a state the route can reach: isSeller
  // precedes it and only passes when req.role is "seller", and both ways that gets
  // set leave req.seller present. The fallback is a guard against a future change
  // to the chain, so what is pinned here is that it yields a stable key instead of
  // throwing - not a request shape production has.
  const res = await read("none", "203.0.113.9");

  expect(res.status).toBe(200);
  expect(r.incr.mock.calls[0][0]).toBe("ratelimit:order-seller-payments:ip-203.0.113.9");
});

it("refuses the read once the allowance is spent, in its own words", async () => {
  r.incr.mockResolvedValue(61);

  const res = await read("seller-1", "203.0.113.9");

  expect(res.status).toBe(429);
  const body = await res.json();
  expect(body.message).toMatch(/Too many payments refreshes/);
  expect(body.message).not.toMatch(/case actions|refund queue|resend requests/);
});

// Who pays for the case read, driven through the router itself.
//
// The order page asks for GET /cases/:orderId on every view, so an admin working the cases
// queue spends one read per order page. That read used to spend the buyer's thirty an hour,
// which two pages of triage exhausts - and the panel's catch could not tell the resulting
// 429 from a 404, so the page drew no case at all. The bucket is the cause, so the bucket is
// what this file proves: an admin's read counts on the admin read allowance, a buyer's still
// counts on the buyer's, and neither spends the other's.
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
// The account each request is made as. The limiter keys on what isAuthenticated puts on the
// request, so the identity is the input this file varies.
let identity: any = { id: "buyer-1" };
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = identity;
    if (identity?.role === "admin") req.admin = identity;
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
import { CASE_ADMIN_READ_LIMIT, CASE_BUYER_LIMIT } from "../../apps/order-service/src/middleware/rateLimiter";
import router from "../../apps/order-service/src/routes/order.routes";

const r = redis as any;

const BUYER_BUCKET = "ratelimit:order-case-buyer:user-buyer-1";
const ADMIN_BUCKET = "ratelimit:order-case-admin-read:user-admin-1";
const ADMIN_ALLOWANCE = 600;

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
  identity = { id: "buyer-1" };
  r.incr.mockResolvedValue(1);
  r.pexpire.mockResolvedValue(1);
  r.pttl.mockResolvedValue(60_000);
});

const readCase = () => fetch(`${base}/order/cases/507f1f77bcf86cd799439011`);

it("counts a buyer's read on the buyer's bucket, unchanged", async () => {
  const res = await readCase();

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalledWith(BUYER_BUCKET);
});

it("counts an admin's read on the admin read bucket, and never the buyer's", async () => {
  identity = { id: "admin-1", role: "admin" };

  const res = await readCase();

  expect(res.status).toBe(200);
  const keys = r.incr.mock.calls.map((call: any[]) => call[0]);
  expect(keys).toEqual([ADMIN_BUCKET]);
  expect(keys).not.toContain(BUYER_BUCKET);
});

it("keeps two admins on two buckets, so one cannot be starved by the other", async () => {
  identity = { id: "admin-1", role: "admin" };
  await readCase();
  identity = { id: "admin-2", role: "admin" };
  await readCase();

  const keys = r.incr.mock.calls.map((call: any[]) => call[0]);
  expect(keys).toEqual([
    "ratelimit:order-case-admin-read:user-admin-1",
    "ratelimit:order-case-admin-read:user-admin-2",
  ]);
});

it("lets a triage session through: the admin allowance is far past any queue page", async () => {
  identity = { id: "admin-1", role: "admin" };
  // The queue shows twenty rows a page, so a long session is dozens of order pages, not
  // hundreds. One read below the ceiling still answers 200.
  r.incr.mockResolvedValue(ADMIN_ALLOWANCE);

  const res = await readCase();

  expect(res.status).toBe(200);
});

it("refuses the read past the allowance, in the case reads' own words", async () => {
  identity = { id: "admin-1", role: "admin" };
  r.incr.mockResolvedValue(ADMIN_ALLOWANCE + 1);

  const res = await readCase();

  expect(res.status).toBe(429);
  const body = await res.json();
  expect(body.message).toMatch(/Too many case reads/);
  // Not the buyer's words, not the case actions' words: the admin's read answers as itself.
  expect(body.message).not.toMatch(/case requests|case actions|refund queue|order page loads/);
  expect(r.incr).toHaveBeenCalledWith(ADMIN_BUCKET);
});

// The numbers themselves, because they are the only thing separating a buyer from an admin
// here. Widening the buyer's allowance to 6000 left every case above green: the route would
// still have been right and the bucket it was meant to protect would have been gone.
it("keeps the buyer's allowance where it was and the admin's far above a triage session", () => {
  expect(CASE_BUYER_LIMIT.max).toBe(30);
  expect(CASE_BUYER_LIMIT.windowMs).toBe(60 * 60 * 1000);
  expect(CASE_ADMIN_READ_LIMIT.max).toBe(600);
  expect(CASE_ADMIN_READ_LIMIT.windowMs).toBe(60 * 60 * 1000);
  // Two buckets, two prefixes: one prefix would mean the admin's reads spend the buyer's
  // allowance whatever the route says.
  expect(CASE_ADMIN_READ_LIMIT.prefix).not.toBe(CASE_BUYER_LIMIT.prefix);
});

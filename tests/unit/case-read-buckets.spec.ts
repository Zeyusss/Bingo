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
// The write routes carry the double-submit CSRF check, which is not what this file is about:
// it needs a header and a signed refresh cookie, and a 403 from it would keep every write from
// reaching the limiter this file measures. Reads do not carry it, which is why only the write
// cases below needed this.
jest.mock("@packages/middleware/csrf", () => ({
  requireCsrf: () => (_req: any, _res: any, next: any) => next(),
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
import {
  CASE_ADMIN_READ_LIMIT,
  CASE_BUYER_LIMIT,
  CASE_BUYER_READ_LIMIT,
} from "../../apps/order-service/src/middleware/rateLimiter";
import router from "../../apps/order-service/src/routes/order.routes";

const r = redis as any;

const BUYER_BUCKET = "ratelimit:order-case-buyer:user-buyer-1";
const BUYER_READ_BUCKET = "ratelimit:order-case-buyer-read:user-buyer-1";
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

it("counts a buyer's read on the buyer's read bucket, not the write one", async () => {
  const res = await readCase();

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalledWith(BUYER_READ_BUCKET);
  // One bucket for both would mean the screen a buyer reloads while it is failing spends the
  // allowance that stops a loop of case creations - the reload is the safe thing to do and it
  // was the expensive one.
  expect(r.incr).not.toHaveBeenCalledWith(BUYER_BUCKET);
});

it("counts a buyer's case creation on the write bucket, not the read one", async () => {
  const res = await fetch(`${base}/order/cases`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderId: "507f1f77bcf86cd799439011", reason: "not delivered" }),
  });

  expect(res.status).toBe(200);
  const keys = r.incr.mock.calls.map((call: any[]) => call[0]);
  expect(keys).toEqual([BUYER_BUCKET]);
});

it("does not lock out a buyer reloading a failing screen: forty reads still answer", async () => {
  // Forty reloads of a case screen, counted as the limiter counts them. Before the split the
  // thirty-first was a 429 and the buyer spent the rest of the hour unable to look at the case
  // they had just opened about the screen being broken.
  let count = 0;
  r.incr.mockImplementation(async () => (count += 1));

  for (let i = 0; i < 40; i += 1) {
    const res = await readCase();
    expect(res.status).toBe(200);
  }
  expect(count).toBe(40);
  expect(CASE_BUYER_READ_LIMIT.max).toBeGreaterThan(40);
});

it("still stops a loop of case creations, on the write bucket and its own words", async () => {
  r.incr.mockResolvedValue(CASE_BUYER_LIMIT.max + 1);

  const res = await fetch(`${base}/order/cases`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderId: "507f1f77bcf86cd799439011", reason: "not delivered" }),
  });

  expect(res.status).toBe(429);
  const body = await res.json();
  expect(body.message).toMatch(/Too many case requests/);
  expect(r.incr).toHaveBeenCalledWith(BUYER_BUCKET);
});

it("spends the two allowances independently: a buyer at the write ceiling can still read", async () => {
  // The write bucket is exhausted and the read bucket is not. The limiter is one call per
  // request, so this is driven by which bucket the route chose: a write at the ceiling answers
  // 429 while the read that follows answers 200 on its own count.
  r.incr.mockImplementation(async (key: string) =>
    key === BUYER_BUCKET ? CASE_BUYER_LIMIT.max + 1 : 1,
  );

  const write = await fetch(`${base}/order/cases`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderId: "507f1f77bcf86cd799439011", reason: "not delivered" }),
  });
  expect(write.status).toBe(429);

  const read = await readCase();
  expect(read.status).toBe(200);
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
  // The read allowance is its own bucket with its own number: two a minute sustained, which is
  // far above what reading produces and still bounded, so a page looping on a failing read is
  // stopped rather than left to spend the gateway's budget.
  expect(CASE_BUYER_READ_LIMIT.max).toBe(120);
  expect(CASE_BUYER_READ_LIMIT.windowMs).toBe(60 * 60 * 1000);
  expect(CASE_BUYER_READ_LIMIT.prefix).not.toBe(CASE_BUYER_LIMIT.prefix);
  // The refusal has to be true about the window it is refusing on: a message that says a few
  // minutes while the window is an hour sends the buyer into a loop and teaches them the limit
  // is broken. Both buckets wait an hour, so both messages say an hour.
  expect(CASE_BUYER_READ_LIMIT.message).toMatch(/an hour/);
  expect(CASE_BUYER_LIMIT.message).toMatch(/an hour/);
});

// The reconciliation clear's limiter, driven through the route itself.
//
// Static analysis reads this route as "authorization but not rate-limited", so
// the point of this file is to show what a request actually does: the router is
// mounted and real requests are sent through it, so the limiter is exercised on
// the path a request takes, not asserted from the registration's shape.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    // The step-up marker this session wrote when a code was entered, and it is recent: the
    // money route's guard passes here, so each case reaches the refusal it was written for
    // rather than stopping at the second factor. The guard's own refusal is proven in
    // admin-step-up-guard.spec.ts and on the real routes in admin-step-up-reconciliation.spec.ts.
    get: jest.fn(async (key: string) =>
      String(key).startsWith("recent-admin-mfa:") ? new Date().toISOString() : null,
    ),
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
    // The role the money guard reads to decide whether the second factor applies.
    req.user = { id: "admin-1", role: "admin" };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    // The role the money guard reads to decide whether the second factor applies.
    req.user = { id: "admin-1", role: "admin" };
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
import cookieParser from "cookie-parser";
import { once } from "events";
import redis from "@packages/libs/redis";
import { ADMIN_CASE_LIMIT } from "../../apps/order-service/src/middleware/rateLimiter";
import router from "../../apps/order-service/src/routes/order.routes";
import { sessionFor } from "../helpers/csrf-session";

const r = redis as any;

const app = express();
app.use(express.json());
app.use(cookieParser());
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

const clear = () =>
  fetch(`${base}/order/admin-clear-reconciliation/507f1f77bcf86cd799439011`, { method: "POST", headers: sessionFor("admin").headers });

it("counts the clear on its own bucket, keyed by the admin", async () => {
  const res = await clear();

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalled();
  expect(r.incr.mock.calls[0][0]).toBe("ratelimit:order-admin-clear-reconciliation:user-admin-1");
  // Its own bucket: nothing the case routes or the refund queue count.
  expect(r.incr.mock.calls[0][0]).not.toContain(ADMIN_CASE_LIMIT.prefix);
});

it("refuses the request once the allowance is spent, in its own words", async () => {
  r.incr.mockResolvedValue(ADMIN_CASE_LIMIT.max + 1);

  const res = await clear();

  expect(res.status).toBe(429);
  const body = await res.json();
  expect(body.message).toMatch(/Too many reconciliation clears/);
  expect(body.message).not.toMatch(/case actions|refund queue|resend requests/);
});

// The lost-chargeback close: the route code scanning reports as
// "authorization but not rate-limited" even though it mounts a limiter identical in every
// field to the clear's above. Same answer as the clear - drive it and show the bucket, so the
// claim in the comment is a measurement rather than a reading of the registration.
const closeLost = () =>
  fetch(`${base}/order/admin-close-lost-chargeback/507f1f77bcf86cd799439011`, {
    method: "POST",
    headers: sessionFor("admin").headers,
  });

it("counts the lost-chargeback close on its own bucket, keyed by the admin", async () => {
  const res = await closeLost();

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalled();
  expect(r.incr.mock.calls[0][0]).toBe(
    "ratelimit:order-admin-close-lost-chargeback:user-admin-1",
  );
  // Its own bucket: closing a loss must not spend the allowance that completes orders.
  expect(r.incr.mock.calls[0][0]).not.toContain(ADMIN_CASE_LIMIT.prefix);
});

it("refuses the lost-chargeback close once its allowance is spent, in its own words", async () => {
  r.incr.mockResolvedValue(ADMIN_CASE_LIMIT.max + 1);

  const res = await closeLost();

  expect(res.status).toBe(429);
  const body = await res.json();
  expect(body.message).toMatch(/Too many chargeback closes/);
  expect(body.message).not.toMatch(/reconciliation clears|refund queue|resend requests/);
});

// The queue's own limiter, on the route that code scanning reports as
// "authorization but not rate-limited". Nothing drove this one: the clear above
// has its cases, the read had none, so the bucket it counts on was a claim in a
// comment. This is the route the scanner names, and it has to be refused on its
// own key, in its own words, once the allowance is spent.
const queue = () => fetch(`${base}/order/admin-reconciliation-queue`);

it("counts the queue read on its own bucket, keyed by the admin", async () => {
  const res = await queue();

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalled();
  expect(r.incr.mock.calls[0][0]).toBe(
    "ratelimit:order-admin-reconciliation-queue:user-admin-1",
  );
  // Its own bucket, not the case routes': paging the queue must not spend the
  // allowance that decides anything.
  expect(r.incr.mock.calls[0][0]).not.toContain(ADMIN_CASE_LIMIT.prefix);
});

it("refuses the queue read once its allowance is spent, in its own words", async () => {
  r.incr.mockResolvedValue(ADMIN_CASE_LIMIT.max + 1);

  const res = await queue();

  expect(res.status).toBe(429);
  const body = await res.json();
  expect(body.message).toMatch(/Too many reconciliation queue reads/);
  expect(body.message).not.toMatch(/case actions|refund queue|resend requests|reconciliation clears/);
});

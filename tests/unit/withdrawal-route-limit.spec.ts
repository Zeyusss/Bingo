// The withdrawal request's limiter, driven through the route itself.
//
// The sentence is the whole point of this file. The first version of it said the seller had
// "asked to withdraw ten times this hour" - untrue unless all ten were requests, when the
// bucket counts attempts - and then offered "cancel a request you no longer need" as a way
// back in, which is not how a time window works: cancelling returns no slot, and a seller
// following that advice spends an hour finding out. What is true is that they have tried ten
// times this hour and that waiting is the only thing that helps.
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
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "seller-1" };
    req.seller = { id: "seller-1" };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "seller-1" };
    req.seller = { id: "seller-1" };
    next();
  },
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  __esModule: true,
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));
// The controller is not what this file is about: the limiter answers before it runs.
jest.mock("../../apps/order-service/src/controllers/order", () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
});

import express from "express";
import cookieParser from "cookie-parser";
import { once } from "events";
import redis from "@packages/libs/redis";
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

const ask = () =>
  fetch(`${base}/order/seller/withdrawals`, {
    method: "POST",
    headers: { ...sessionFor("seller").headers, "content-type": "application/json" },
    body: JSON.stringify({ amountMinor: 50_000, methodId: "pm_1", idempotencyKey: "k1" }),
  });

it("counts the request on the withdrawal write's own bucket, keyed by the seller", async () => {
  await ask();

  expect(r.incr).toHaveBeenCalled();
  expect(r.incr.mock.calls[0][0]).toBe(
    "ratelimit:order-seller-withdrawal-write:seller-seller-1",
  );
});

it("refuses once the allowance is spent, in words a seller can act on", async () => {
  r.incr.mockResolvedValue(11);

  const res = await ask();

  expect(res.status).toBe(429);
  const body = await res.json();
  expect(body.message).toBe(
    "You have tried to withdraw ten times this hour. Wait an hour before trying again.",
  );
  expect(body.retryAfter).toBe(3600);
  // "tried", not "asked": the bucket counts attempts, and most of them are refused ones.
  expect(body.message).toMatch(/tried to withdraw/);
  // No advice that cannot work: a cancelled request returns no slot in a time window.
  expect(body.message).not.toMatch(/cancel/i);
});

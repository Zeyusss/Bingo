// Row 191, the order-service half. The route had no limiter of its own, which is
// what CodeQL's js/missing-rate-limiting flagged at main.ts:43.
//
// These tests boot the real route - the limiter, the raw body parser and
// createOrder - on a listening server, so what is asserted is the status a
// caller actually gets. A mocked next() would prove nothing about the thing that
// matters here: a signed Stripe delivery must never come back 429, because an
// endpoint Stripe disables stops creating orders, and then buyers pay and no
// order exists.
const counts = new Map<string, number>();
const incremented: string[] = [];
const mockRedis = {
  incr: jest.fn(async (key: string) => {
    incremented.push(key);
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    return next;
  }),
  pexpire: jest.fn(async () => 1),
  pttl: jest.fn(async () => 59_000),
  set: jest.fn(async () => "OK"),
  get: jest.fn(async () => null),
  del: jest.fn(async () => 1),
};

jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn(async () => undefined) }));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    users: { findFirst: jest.fn() },
    notifications: { create: jest.fn() },
  },
}));

// The real handler verifies the signature with constructEvent; any signature
// starting "bogus" stands for a forged or corrupted delivery, which the SDK
// rejects.
jest.mock(
  "stripe",
  () => {
    return class StripeMock {
      webhooks = {
        constructEvent: jest.fn((_body: unknown, signature: string) => {
          if (signature.startsWith("bogus")) {
            throw new Error("No signatures found matching the expected signature for payload");
          }
          // An event type this handler does not act on, so the success path
          // touches nothing else.
          return { id: `evt_${signature}`, type: "charge.refunded", data: { object: {} } };
        }),
      };
      constructor() {}
    };
  },
  { virtual: true },
);

import express from "express";
import bodyParser from "body-parser";
import type { Server } from "http";
import { createOrderLimiter } from "../../apps/order-service/src/utils/create-order-limiter";
import { createOrder } from "../../apps/order-service/src/controllers/order";

// The route exactly as main.ts mounts it.
const boot = async (max: number) => {
  const app = express();
  app.post(
    "/api/create-order",
    createOrderLimiter(max),
    bodyParser.raw({ type: "application/json" }),
    (req, res, next) => {
      (req as any).rawBody = req.body;
      next();
    },
    createOrder,
  );
  const server: Server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as any).port;
  return { server, url: `http://127.0.0.1:${port}/api/create-order` };
};

const post = (url: string, signature?: string) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(signature ? { "stripe-signature": signature } : {}),
    },
    body: JSON.stringify({ hello: "world" }),
  });

let open: Server[] = [];

afterEach(() => {
  open.forEach((s) => s.close());
  open = [];
  counts.clear();
  incremented.length = 0;
  jest.clearAllMocks();
});

it("refuses an unsigned flood, and the last allowed request is a real 400 from the handler", async () => {
  const { server, url } = await boot(3);
  open.push(server);

  const statuses: number[] = [];
  for (let i = 0; i < 5; i += 1) statuses.push((await post(url)).status);

  // Three get through the limiter and are refused by the handler itself for the
  // missing signature; the fourth and fifth never reach it.
  expect(statuses).toEqual([400, 400, 400, 429, 429]);

  const blocked = await post(url);
  expect(blocked.status).toBe(429);
  expect(await blocked.json()).toMatchObject({ status: "error", code: "rate_limited" });
  expect(blocked.headers.get("retry-after")).toBe("60");
});

it("never refuses a signed delivery, however many arrive", async () => {
  const { server, url } = await boot(1);
  open.push(server);

  for (let i = 0; i < 50; i += 1) {
    const res = await post(url, `bogus-${i}`);
    // Forged or not, it is a signed request: it reaches the handler and is
    // rejected there with 400, never refused by the limiter with 429.
    expect(res.status).toBe(400);
  }
  expect(incremented).toEqual([]);

  // And nothing was counted against the address: the very next unsigned request
  // is still allowed through to the handler.
  expect((await post(url)).status).toBe(400);
});

it("counts a valid signed delivery against nobody, and an unsigned burst after it still gets its full allowance", async () => {
  const { server, url } = await boot(2);
  open.push(server);

  // A real signed delivery succeeds: constructEvent accepts the signature and the
  // handler acknowledges the event.
  const ok = await post(url, "good");
  expect(ok.status).toBe(200);

  // Two unsigned requests still fit the allowance, which a counted delivery
  // would have eaten.
  expect((await post(url)).status).toBe(400);
  expect((await post(url)).status).toBe(400);
  expect((await post(url)).status).toBe(429);

  // The counter is the unsigned one, keyed per address, and never a signature
  // bucket.
  expect(incremented.every((k) => k.startsWith("ratelimit:create-order-anon:anon:"))).toBe(true);
});

it("keeps the limiter's own counters apart from the gateway's", async () => {
  const { server, url } = await boot(1);
  open.push(server);

  await post(url);
  expect(incremented[0]).toBe("ratelimit:create-order-anon:anon:127.0.0.1");
});

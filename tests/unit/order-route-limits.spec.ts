// The seven routes the analyzer found with no ceiling at all, and the bucket
// each one counts on (CodeQL "missing rate limiting", read at c21d8efc).
//
// Five are writes on the order service and one is the admin customization read.
// The file drives the real routers and reads back the Redis key each request
// counts on, then drives the ceiling with a real counter, so the number a route
// refuses at is the number asserted rather than a mock's agreement. The last case
// checks the seven buckets are seven: two routes sharing a store name is a
// limiter that does not limit the way it reads.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: jest.fn().mockResolvedValue(1),
    pexpire: jest.fn().mockResolvedValue(1),
    pttl: jest.fn().mockResolvedValue(60_000),
    decr: jest.fn().mockResolvedValue(0),
    del: jest.fn().mockResolvedValue(1),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue("OK"),
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "user-1" };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "user-1" };
    next();
  },
}));
jest.mock("@packages/middleware/closed-account-order-reads", () => ({
  allowClosedAccountOrderReads: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/csrf", () => ({
  requireCsrf: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
  isUser: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));
const asHandler = () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
};
jest.mock("../../apps/order-service/src/controllers/order", () => asHandler());
jest.mock("../../apps/admin-service/src/controllers/admin", () => asHandler());

import express from "express";
import { once } from "events";
import redis from "@packages/libs/redis";

const r = redis as any;

// The seven, each with the ceiling this commit argues for and the words its
// refusal uses. The ceiling is in the table because the point is that they are
// not all the same number: a dispute is five a minute, a settings read is sixty.
const limited = [
  {
    name: "the seller's status update",
    method: "PUT",
    path: "/update-status/order-1",
    bucket: "order-seller-status",
    max: 30,
    words: /Too many order status updates/,
  },
  {
    name: "the admin's status change",
    method: "PUT",
    path: "/admin-update-status/order-1",
    bucket: "order-admin-status",
    max: 30,
    words: /Too many order status changes/,
  },
  {
    name: "the buyer's cancellation",
    method: "PUT",
    path: "/cancel-order/order-1",
    bucket: "order-cancel",
    max: 10,
    words: /Too many cancellation requests/,
  },
  {
    name: "the buyer's delivery confirmation",
    method: "POST",
    path: "/confirm-delivery/order-1",
    bucket: "order-confirm-delivery",
    max: 20,
    words: /Too many delivery confirmations/,
  },
  {
    name: "the buyer's delivery dispute",
    method: "POST",
    path: "/dispute-delivery/order-1",
    bucket: "order-dispute-delivery",
    max: 5,
    words: /Too many delivery disputes/,
  },
  {
    name: "the admin's dispute decision",
    method: "POST",
    path: "/resolve-delivery-dispute/order-1",
    bucket: "order-resolve-dispute",
    max: 10,
    words: /Too many dispute decisions/,
  },
  {
    name: "the admin's customization read",
    method: "GET",
    path: "/get-all",
    bucket: "admin-customizations-read",
    max: 60,
    words: /Too many customization reads/,
  },
] as const;

let server: any;
let base: string;

beforeAll(async () => {
  const orderRouter = require("../../apps/order-service/src/routes/order.routes").default;
  const adminRouter = require("../../apps/admin-service/src/routes/admin.routes").default;
  const app = express();
  app.use(express.json());
  app.use(orderRouter);
  app.use(adminRouter);
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(() => server?.close());

beforeEach(() => {
  jest.clearAllMocks();
  r.incr.mockResolvedValue(1);
  r.pexpire.mockResolvedValue(1);
  r.pttl.mockResolvedValue(60_000);
});

const call = (route: { method: string; path: string }) =>
  fetch(`${base}${route.path}`, { method: route.method });

describe.each(limited)("$name", (route) => {
  it("counts on its own bucket, keyed by the account", async () => {
    const res = await call(route);

    expect(res.status).toBe(200);
    expect(r.incr).toHaveBeenCalledWith(`ratelimit:${route.bucket}:user-user-1`);
  });

  it(`lets exactly ${route.max} through and refuses the next with its own words`, async () => {
    const hits = new Map<string, number>();
    r.incr.mockImplementation(async (key: string) => {
      const next = (hits.get(key) ?? 0) + 1;
      hits.set(key, next);
      return next;
    });

    for (let i = 1; i <= route.max; i += 1) {
      expect((await call(route)).status).toBe(200);
    }

    const refused = await call(route);
    expect(refused.status).toBe(429);
    const body = await refused.json();
    expect(body.message).toMatch(route.words);
    expect(body.retryAfter).toBe(60);
  });
});

it("gives the seven seven different buckets", async () => {
  // A copy-pasted store name would leave two routes sharing one allowance, and
  // each route's own case above would still pass - it asserts the name it was
  // given, not that the name is its own. This is the case that notices.
  const keys: string[] = [];
  for (const route of limited) {
    r.incr.mockClear();
    await call(route);
    keys.push(String(r.incr.mock.calls[0]?.[0]));
  }

  expect(keys).toHaveLength(7);
  expect(new Set(keys).size).toBe(7);
});

// The admin routes count the account, and only once the account is let in.
//
// The limiter sits after isAuthenticated/isAdmin in each chain, so a request the
// auth layer refuses never reaches the bucket. That ordering is the reason the
// key can be the account's at all, and it is a behaviour, not a source string:
// this mounts the router, sends a request with no admin session and asserts the
// count did not move, then one with an admin session and asserts it did.
//
// The cash door's two registrations carry two buckets, and their order is what is
// asserted at the bottom of this file: the network bucket in front of the guards,
// the account bucket behind them. Both moves that shaped that chain were made to
// satisfy a checker, and neither would have redded a test written against the
// handler - a reorder is only visible to a spec that mounts the router and looks at
// which key moved. A comment explaining the order is a comment; this is a lock.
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
// The seller's password re-entry on the money routes is not this file's subject - the order of
// the two buckets is - so both shapes of the guard pass here and each case reaches the bucket it
// was written for. Its own refusal is proven on the real routes in
// seller-delivery-reauth-route.spec.ts and seller-uncollected-cod-reauth-route.spec.ts.
jest.mock("@packages/middleware/requireRecentReauth", () => ({
  __esModule: true,
  requireRecentReauth: () => (_req: any, _res: any, next: any) => next(),
  requireRecentReauthSaying: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

// A request carrying x-test-no-admin is refused where the app refuses it: at the
// authentication middleware, before anything downstream runs.
const refuse = (req: any, res: any, next: any) => {
  if (req.headers["x-test-no-admin"] || req.headers["x-test-no-session"]) {
    res.status(403).json({ message: "Not signed in" });
    return;
  }
  // The account the limiter behind this guard will key on. Named per request so the
  // cash door's two registrations can be told apart in one file: the seller's bucket
  // and the admin's are separate keys, and one hardcoded id would hide that.
  // The role travels with the account: the money guard on the admin door reads it, and the
  // seller door's session is a seller's. One hardcoded role would make a seller look like an
  // operator on a file whose subject is telling the two doors apart.
  const account = String(req.headers["x-test-account"] ?? "admin-1");
  req.user = { id: account, role: /^seller/.test(account) ? "seller" : "admin" };
  next();
};

jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({ __esModule: true, default: refuse }));
jest.mock("@packages/middleware/isAuthenticated", () => ({ __esModule: true, default: refuse }));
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
import cookieParser from "cookie-parser";
import { once } from "events";
import redis from "@packages/libs/redis";
import { ADMIN_CASE_LIMIT } from "../../apps/order-service/src/middleware/rateLimiter";
import router from "../../apps/order-service/src/routes/order.routes";
import { sessionFor } from "../helpers/csrf-session";

const r = redis as any;

const app = express();
app.use(express.json());
// The cash door is a write, so its chain ends in the CSRF guard; a request with a
// session has to present the pair that guard recomputes from, or the spec would be
// measuring the refusal rather than the route.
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

const queue = (headers: Record<string, string> = {}) =>
  fetch(`${base}/order/admin-refunds-needing-attention`, { headers });

it("refuses a request with no admin session without spending the bucket", async () => {
  const res = await queue({ "x-test-no-admin": "1" });

  expect(res.status).toBe(403);
  // Nothing downstream ran, so nothing was counted: an unauthenticated caller
  // cannot drain an admin's allowance.
  expect(r.incr).not.toHaveBeenCalled();
});

it("spends the bucket for a request the account is let through", async () => {
  const res = await queue();

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalledTimes(1);
  expect(r.incr.mock.calls[0][0]).toBe(`ratelimit:${ADMIN_CASE_LIMIT.prefix}:user-admin-1`);
});

// The cash door: two registrations, two buckets each, and an order between them that
// nothing else in this repo would notice changing.
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const doors = [
  { name: "the seller's door", path: `/order/seller/close-uncollected-cod/${ORDER_ID}`, role: "seller" as const },
  { name: "the admin's door", path: `/order/admin-close-uncollected-cod/${ORDER_ID}`, role: "admin" as const },
];

const closeDoor = (path: string, headers: Record<string, string>) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ reason: "The courier collected nothing." }),
  });

const counted = () => r.incr.mock.calls.map((call: any[]) => String(call[0]));

describe.each(doors)("$name", ({ path, role }) => {
  it("spends the network bucket on a refused request, and not the account's", async () => {
    const res = await closeDoor(path, { "x-test-no-session": "1" });

    expect(res.status).toBe(403);
    // The bucket in front of the guards is the only one that moved: it bounds
    // unauthenticated load on a route that reads an order for whoever asks.
    expect(counted()).toHaveLength(1);
    expect(counted()[0]).toMatch(/^ratelimit:order-close-uncollected-cod-net:ip-/);
    // And the account's did not, because it sits behind the guard that refused.
    expect(counted().some((key: string) => key.includes(":user-"))).toBe(false);
  });

  it("spends both buckets, network first, once the account is let in", async () => {
    const session = sessionFor(role, `${role}-1`);
    const res = await closeDoor(path, {
      ...session.headers,
      "x-test-account": `${role}-1`,
    });

    expect(res.status).toBe(200);
    const keys = counted();
    expect(keys).toHaveLength(2);
    // Order, not only presence: the network bucket counted first, the account's second.
    expect(keys[0]).toMatch(/^ratelimit:order-close-uncollected-cod-net:ip-/);
    expect(keys[1]).toBe(`ratelimit:order-close-uncollected-cod:user-${role}-1`);
  });
});

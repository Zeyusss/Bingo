// A case decision, a refund settlement and an admin status change all act on
// money, and the rule for an admin action is a fresh session (isAuthenticatedFresh
// .ts:4-7). These seven carried isAuthenticated alone, so a token issued before a
// password change could still decide a case and mark money returned - in the same
// file where admin-cancel-order already demanded a fresh session. This mounts the
// real order router and sends each of them a stale session.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: jest.fn().mockResolvedValue(1),
    pexpire: jest.fn().mockResolvedValue(1),
    pttl: jest.fn().mockResolvedValue(60_000),
    decr: jest.fn().mockResolvedValue(0),
    del: jest.fn().mockResolvedValue(1),
    // The money routes also ask for the step-up marker this session wrote when a code was
    // entered; it is recent, so the freshness check is what these cases measure.
    get: jest.fn(async (key: string) =>
      String(key).startsWith("recent-admin-mfa:") ? new Date().toISOString() : null,
    ),
    set: jest.fn().mockResolvedValue("OK"),
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, res: any, next: any) => {
    if (req.headers["x-test-no-session"]) {
      return res.status(401).json({ message: "Unauthorized ! Token Invalid." });
    }
    req.user = { id: "admin-1", role: "admin" };
    return next();
  },
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, res: any, next: any) => {
    if (req.headers["x-test-stale"]) {
      return res.status(401).json({ message: "Your password changed. Please sign in again.", code: "SESSION_STALE" });
    }
    // The real guard loads the session's identity as well as checking freshness, and the money
    // guard behind it reads that identity: without it a fresh request would be refused as
    // tokenless and this case would pass for the wrong reason.
    req.user = { id: "admin-1", role: "admin" };
    return next();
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
import cookieParser from "cookie-parser";
import { once } from "events";
import router from "../../apps/order-service/src/routes/order.routes";
import { sessionFor } from "../helpers/csrf-session";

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

// The admin writes that reach money or a buyer's claim.
const moneyRoutes: [string, string][] = [
  ["POST", "/order/cases/case-1/admin-request"],
  ["POST", "/order/cases/case-1/decision"],
  ["POST", "/order/cases/case-1/reopen"],
  ["POST", "/order/cases/case-1/settle-refund"],
  ["POST", "/order/cases/case-1/clear-unattributed"],
  ["PUT", "/order/admin-update-status/order-1"],
  ["POST", "/order/admin-settle-refund/order-1"],
];

const call = (method: string, path: string, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...sessionFor("admin").headers, ...headers }, body: method === "GET" ? undefined : "{}" });

describe.each(moneyRoutes)("%s %s", (method, path) => {
  it("refuses a session older than the last password change", async () => {
    const res = await call(method, path, { "x-test-stale": "1" });

    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("SESSION_STALE");
  });
});

it("lets a fresh session through, so the refusal above is the freshness check", async () => {
  const res = await call("POST", "/order/cases/case-1/decision");

  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

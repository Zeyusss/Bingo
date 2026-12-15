// The admin console's CSRF check runs before the limiter that counts the write, not after.
//
// This is the same defect the seller mount was fixed for on 2026-12-12 and the order-service
// admin and buyer routes on 2026-12-14, on a mount neither of those fixes could reach: the
// checker's rule read `/seller/` and `/order/` paths only, so `apps/admin-service` was outside
// it while thirty-six of its chains ran `adminWriteLimiter` before `adminCsrf`. A cross-site
// forged request never carries a valid token - it does not have to - so every forged attempt
// spent a slot of the allowance before the refusal.
//
// **What the bucket counts, checked rather than assumed:** `adminWriteKey`
// (`apps/admin-service/src/middleware/write-limiter.ts`) returns `admin-<id>` from
// `req.user?.id ?? req.admin?.id`, so this bucket is the acting ACCOUNT, and the client address
// is only the fallback for a request that reaches the limiter with no account on it. On the
// thirty-two admin chains `isAdmin` has already put the operator on `req.user`; on the four
// user-notification writes the actor is the buyer, so the bucket there is the buyer's account.
// The defect the ordering fixes is the same on both: a forged request that reaches the limiter
// spends a slot of the allowance the caller's key shares before the token check can refuse it.
// What the assertions below hold to is the COST - a forged request must not move the bucket at
// all - because a stack-order assertion passes on a chain that reorders the middleware without
// changing what a refusal costs.
//
// The CSRF module, the session middleware and the controllers are doubled: what this file needs
// is a CSRF check that answers differently from the auth layer, so the order is observable.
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
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const session = (req: any, res: any, next: any) => {
  if (req.headers["x-test-no-session"]) {
    res.status(401).json({ status: "error", code: "SESSION_MISSING", message: "Not signed in" });
    return;
  }
  req.user = { id: "admin-1", role: "admin" };
  req.admin = { id: "admin-1" };
  next();
};
jest.mock("@packages/middleware/isAuthenticated", () => ({ __esModule: true, default: session }));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({ __esModule: true, default: session }));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  __esModule: true,
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isAdminOrSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
  isUser: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/require-browser-origin", () => ({
  __esModule: true,
  requireBrowserOrigin: (_req: any, _res: any, next: any) => next(),
}));
// The double answers the way the real check does - 403 with the tree's own
// `CSRF_FAILURE_CODE` ("CSRF_TOKEN_MISSING", packages/middleware/csrf.ts:33) - so the status and
// body a case asserts are the ones a forged page really meets.
jest.mock("@packages/middleware/csrf", () => ({
  __esModule: true,
  requireCsrf: () => (req: any, res: any, next: any) => {
    if (req.headers["x-test-bad-csrf"]) {
      res.status(403).json({ status: "error", code: "CSRF_TOKEN_MISSING", message: "Missing or invalid CSRF token." });
      return;
    }
    next();
  },
}));
jest.mock("../../apps/admin-service/src/controllers/admin", () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
});
jest.mock("../../apps/admin-service/src/routes/cron-jobs.routes", () => ({
  __esModule: true,
  default: (() => {
    const express = require("express");
    return express.Router();
  })(),
}));

import express from "express";
import { once } from "events";
import redis from "@packages/libs/redis";

const r = redis as any;

// Every admin route that carries both a limiter and a CSRF guard, named rather than discovered:
// a route added later without this order is a gap a reader can see against this list instead of
// one this file quietly does not cover.
const routes = [
  { method: "POST", path: "/admin/api/reviews/hide" },
  { method: "POST", path: "/admin/api/reviews/delete" },
  { method: "POST", path: "/admin/api/add-new-admin" },
  { method: "POST", path: "/admin/api/sellers/s-1/block" },
  { method: "POST", path: "/admin/api/sellers/s-1/demote-to-user" },
  { method: "POST", path: "/admin/api/sellers/s-1/promote-to-admin" },
  { method: "DELETE", path: "/admin/api/sellers/s-1" },
  { method: "PUT", path: "/admin/api/sellers/s-1" },
  { method: "PATCH", path: "/admin/api/sellers/s-1/restore" },
  { method: "PATCH", path: "/admin/api/platform-fee-rate" },
  { method: "PATCH", path: "/admin/api/notifications/mark-all-read" },
  { method: "DELETE", path: "/admin/api/notifications/delete-all-read" },
  { method: "PATCH", path: "/admin/api/notifications/n-1/read" },
  { method: "DELETE", path: "/admin/api/notifications/n-1" },
  { method: "PATCH", path: "/admin/api/user-notifications/mark-all-read" },
  { method: "DELETE", path: "/admin/api/user-notifications/delete-all-read" },
  { method: "PATCH", path: "/admin/api/user-notifications/n-1/read" },
  { method: "DELETE", path: "/admin/api/user-notifications/n-1" },
  { method: "POST", path: "/admin/api/users/u-1/block" },
  { method: "DELETE", path: "/admin/api/users/u-1" },
  { method: "PUT", path: "/admin/api/users/u-1" },
  { method: "POST", path: "/admin/api/users/u-1/promote-to-seller" },
  { method: "PATCH", path: "/admin/api/users/u-1/restore" },
  { method: "POST", path: "/admin/api/config/category" },
  { method: "POST", path: "/admin/api/config/subcategory" },
  { method: "DELETE", path: "/admin/api/config/category/books" },
  { method: "DELETE", path: "/admin/api/config/subcategory/books/fiction" },
  { method: "PUT", path: "/admin/api/config/categories/reorder" },
  { method: "PUT", path: "/admin/api/config/subcategories/reorder" },
  { method: "PUT", path: "/admin/api/config/subcategories/move" },
  { method: "POST", path: "/admin/api/verifications/s-1/review" },
  { method: "POST", path: "/admin/api/sliders" },
  { method: "PUT", path: "/admin/api/sliders/reorder" },
  { method: "PUT", path: "/admin/api/sliders/sl-1" },
  { method: "DELETE", path: "/admin/api/sliders/sl-1" },
  { method: "POST", path: "/admin/api/sliders/upload-image" },
] as const;

let server: any;
let base = "";

beforeAll(async () => {
  const router = require("../../apps/admin-service/src/routes/admin.routes").default;
  const app = express();
  app.use(express.json());
  app.use("/admin/api", router);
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

describe.each(routes)("$method $path", ({ method, path }) => {
  it("refuses a forged request without spending the bucket", async () => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "x-test-bad-csrf": "1", "content-type": "application/json" },
      body: "{}",
    });

    // The refusal a forged page meets: the token check, not the allowance.
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("CSRF_TOKEN_MISSING");
    // The cost: nothing reached the limiter, so nothing was counted against the account the
    // request would have acted as. This is the assertion that reds when the two guards are put
    // back the other way round.
    expect(r.incr).not.toHaveBeenCalled();
  });
});

it("still counts a well-formed request, so the assertion above is not vacuous", async () => {
  // The control. Without it, a chain that refuses everything - or a limiter that never runs at
  // all - would pass every case above.
  const res = await fetch(`${base}/admin/api/reviews/hide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });

  expect(res.status).toBe(200);
  expect(r.incr).toHaveBeenCalled();
  // And the bucket it counted is the ACCOUNT. This assertion said the opposite until the rekey:
  // when this spec was written the limiter keyed on the client address, and the case pinned that
  // because the row that named the defect claimed the account and the tree said otherwise. The
  // rekey made the row's claim true, so the case now pins the account - which is the point of
  // keeping it: the double sets `req.user` to the admin, and a limiter that went back to the
  // address would red this line rather than pass quietly.
  const keys = r.incr.mock.calls.map((call: any[]) => String(call[0]));
  expect(keys.some((key: string) => key.includes("admin-1"))).toBe(true);
  expect(keys.some((key: string) => /203\.0\.113\.|ip-/.test(key))).toBe(false);
});

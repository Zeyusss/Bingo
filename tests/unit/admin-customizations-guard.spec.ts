// The customization list was the one admin route registered with no guard at all,
// sitting between two neighbours that both carry isAuthenticated and isAdmin:
// anything that could reach admin-service could read it. This mounts the real
// router and asks it three ways - no session, a buyer's session, an admin's.
jest.mock("../../apps/admin-service/src/controllers/admin", () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
});
jest.mock("../../apps/admin-service/src/routes/cron-jobs.routes", () => ({
  __esModule: true,
  default: (_req: any, res: any) => res.status(200).json({ ok: true }),
}));

// The route carries a limiter now, so every request counts somewhere. Without a
// store that answers, the limiter waits on a Redis socket and this test times out
// on a route that is working - the same stand-in read-route-limits.spec.ts uses.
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

// The real middleware reads cookies and the account database. What this test is
// about is whether the guard runs at all, so each stand-in makes the decision the
// real one makes for the session the header describes.
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, res: any, next: any) => {
    const role = req.headers["x-test-role"];
    if (!role) return res.status(401).json({ message: "Unauthorized ! Token Invalid." });
    const account = { id: `${role}-1`, role };
    if (role === "seller") req.seller = account;
    else req.user = account;
    return next();
  },
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  isAdmin: (req: any, res: any, next: any) =>
    req.user?.role === "admin" ? next() : res.status(403).json({ message: "Admins only" }),
  isSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));

import express from "express";
import { once } from "events";
import router from "../../apps/admin-service/src/routes/admin.routes";

const app = express();
app.use(express.json());
app.use("/admin", router);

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

const getCustomizations = (role?: string) =>
  fetch(`${base}/admin/get-all`, role ? { headers: { "x-test-role": role } } : undefined);

it("refuses a caller with no session", async () => {
  const res = await getCustomizations();

  expect(res.status).toBe(401);
});

it("refuses a signed-in buyer", async () => {
  const res = await getCustomizations("user");

  expect(res.status).toBe(403);
});

it("answers an admin", async () => {
  const res = await getCustomizations("admin");

  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

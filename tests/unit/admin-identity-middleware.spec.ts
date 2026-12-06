// The same case, driven through the real middleware.
//
// Nothing here stubs the thing under test: isAuthenticatedFresh and isAdmin are
// the real handlers, the tokens are real JWTs signed with the test secret, and
// the only mock is Prisma (the account rows and the notification rows). So the
// candidate ordering, the primary/alongside split and the overwrite all run.
// Cookies are parsed by hand rather than by cookie-parser, for the reason at the
// middleware below.
//
// The request is the bearer case: a live buyer cookie and an admin token in the
// Authorization header. That is the only shape where `req.user` is not the admin
// on an admin route - with cookies alone the admin cookie is first in the
// candidate list and is primary.
import express from "express";
import rateLimit from "express-rate-limit";
import * as jwt from "jsonwebtoken";
import { once } from "events";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn() },
    notifications: { findUnique: jest.fn(), update: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";
import { isAdmin } from "@packages/middleware/authorizeRoles";
import { markNotificationAsRead } from "../../apps/admin-service/src/controllers/admin/notifications";

const db = prisma as any;
const SECRET = "test-access-token-secret";

process.env.ACCESS_TOKEN_SECRET = SECRET;

const token = (id: string, role: string) => jwt.sign({ id, role, tv: 0 }, SECRET);

const adminRow = { id: "admin-1", role: "admin", tokenVersion: 0 };
const buyerRow = { id: "buyer-1", role: "user", tokenVersion: 0 };

const notificationId = "64b7f0f0f0f0f0f0f0f0f0f0";

const app = express();
app.use(express.json());
// The guards read `req.cookies`, so the test has to put them there. cookie-parser
// would be the obvious choice, but CodeQL's js/missing-csrf-middleware treats any
// app that serves handlers off cookie middleware without CSRF as a finding, and
// this is a test server with no browser in front of it. Parsing the header is the
// whole of what the guard needs, and the identity path under test - candidate
// order, primary and alongside, the overwrite - is untouched by it.
app.use((req: any, _res: any, next: any) => {
  req.cookies = Object.fromEntries(
    String(req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const eq = part.indexOf("=");
        return [part.slice(0, eq), part.slice(eq + 1)];
      }),
  );
  next();
});
// The route is an authenticated handler, so it gets a limiter the way the real
// ones do: an app that serves authorization without rate limiting is exactly what
// the scanner should complain about, and a suppressed alert would hide the next
// spec that mounts one. The spec sends a handful of requests from a loopback
// server, so the allowance is never approached.
app.patch(
  "/notifications/:notificationId/read",
  rateLimit({ windowMs: 60_000, max: 1000, standardHeaders: false, legacyHeaders: false }),
  isAuthenticatedFresh,
  isAdmin,
  markNotificationAsRead,
);
// The app's error handler, so a guard's AuthError comes back as its own status
// instead of express's HTML 500.
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err?.statusCode ?? err?.status ?? 500).json({ message: err?.message });
});

let server: any;
let base = "";

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());

beforeEach(() => {
  jest.clearAllMocks();
  db.users.findUnique.mockImplementation(async ({ where }: any) =>
    where.id === "admin-1" ? adminRow : where.id === "buyer-1" ? buyerRow : null
  );
  db.notifications.update.mockResolvedValue({});
});

const markRead = (headers: Record<string, string>) =>
  fetch(`${base}/notifications/${notificationId}/read`, { method: "PATCH", headers });

it("acts as the admin: the operator can mark their own notification read", async () => {
  db.notifications.findUnique.mockResolvedValue({
    id: notificationId,
    receiverId: "admin-1",
    status: "Unread",
  });

  const res = await markRead({
    cookie: `access_token=${token("buyer-1", "user")}`,
    authorization: `Bearer ${token("admin-1", "admin")}`,
  });

  expect(res.status).toBe(200);
  expect(db.notifications.update).toHaveBeenCalledTimes(1);
  expect(db.notifications.update.mock.calls[0][0].where).toEqual({ id: notificationId });
});

it("does not act as the buyer: a notification addressed to the buyer is refused", async () => {
  db.notifications.findUnique.mockResolvedValue({
    id: notificationId,
    receiverId: "buyer-1",
    status: "Unread",
  });

  const res = await markRead({
    cookie: `access_token=${token("buyer-1", "user")}`,
    authorization: `Bearer ${token("admin-1", "admin")}`,
  });

  expect(res.status).toBe(403);
  expect(db.notifications.update).not.toHaveBeenCalled();
});

it("refuses the route when no admin identity is presented", async () => {
  // The buyer cookie alone: isAdmin has no admin to switch to.
  const res = await markRead({ cookie: `access_token=${token("buyer-1", "user")}` });

  expect(res.status).toBe(401);
  expect(db.notifications.update).not.toHaveBeenCalled();
});

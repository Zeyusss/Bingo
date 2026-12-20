// After an admin route's guard runs, "who is acting" has to be the operator.
//
// The state here is the bearer case, which is the only way `req.user` is not the
// admin on an admin route: the cookie list is fixed with admin_access_token
// first, so cookies alone always make the admin primary. An admin token that
// arrives as an Authorization bearer behind a live buyer cookie is a later
// candidate - the buyer becomes primary on `req.user`, the admin lands on
// `req.admin`.
//
// isAdmin used to fill `req.user` only when it was empty, so a handler reading
// `req.user` as the actor saw the buyer. markNotificationAsRead is the clearest
// of those: it compared `req.user.id` against the notification's receiver, so
// the operator was refused their own notification. It now writes against the
// admin set the list is built from, which is why the cases below assert the
// where it writes with rather than a single id.
import { isAdmin } from "@packages/middleware/authorizeRoles";
import { markNotificationAsRead } from "../../apps/admin-service/src/controllers/admin/notifications";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findMany: jest.fn() },
    notifications: { findUnique: jest.fn(), updateMany: jest.fn() },
    sellers: { findUnique: jest.fn(), update: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// A request after isAuthenticated: the buyer is primary, the admin is beside it.
const bearerCaseRequest = () => ({
  role: "user",
  user: { id: "buyer-1", role: "user" },
  admin: { id: "admin-1", role: "admin" },
  tokenVersions: { "buyer-1": 0, "admin-1": 0 },
  // The methods each session proved. isAdmin refuses an admin identity without a second
  // factor (docs/security/admin-2fa.md), so a request shaped like a real one carries them.
  authMethods: { "buyer-1": ["pwd"], "admin-1": ["pwd", "totp"] },
  params: { notificationId: "64b7f0f0f0f0f0f0f0f0f0f0" },
});

// The row the two mocks agree on, so a write that matched is visible.
let row: any = null;

beforeEach(() => {
  jest.clearAllMocks();
  row = null;
  db.users.findMany.mockResolvedValue([{ id: "admin-1" }, { id: "admin-2" }]);
  // Mongo's answer to the filter: an absent receiverId constrains nothing.
  db.notifications.updateMany.mockImplementation(async ({ where, data }: any) => {
    const filter = where.receiverId;
    const matched =
      !!row &&
      row.id === where.id &&
      (filter === undefined
        ? true
        : filter && Array.isArray(filter.in)
          ? filter.in.includes(row.receiverId)
          : filter === row.receiverId);
    if (matched && data) Object.assign(row, data);
    return { count: matched ? 1 : 0 };
  });
  db.notifications.findUnique.mockImplementation(async () => row);
});

it("lets the operator mark their own notification read, not the buyer's", async () => {
  const req: any = bearerCaseRequest();
  const guardNext = jest.fn();
  isAdmin(req, makeRes() as any, guardNext);
  expect(guardNext).toHaveBeenCalledWith();
  // The guard's job: the actor is the admin.
  expect(req.user).toMatchObject({ id: "admin-1" });

  row = { id: req.params.notificationId, receiverId: "admin-1", status: "Unread" };

  const res = makeRes();
  await markNotificationAsRead(req, res as any, jest.fn() as any);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(db.notifications.updateMany).toHaveBeenCalledTimes(1);
  // Scoped to the admin set the list is built from, which is what lets the
  // operator click a row another admin's action put on it.
  expect(db.notifications.updateMany.mock.calls[0][0].where).toEqual({
    id: req.params.notificationId,
    receiverId: { in: ["admin-1", "admin-2"] },
  });
  expect(row.status).toBe("Read");
});

it("still refuses a notification addressed to the buyer", async () => {
  const req: any = bearerCaseRequest();
  isAdmin(req, makeRes() as any, jest.fn());

  row = { id: req.params.notificationId, receiverId: "buyer-1", status: "Unread" };

  const res = makeRes();
  const next = jest.fn();
  await markNotificationAsRead(req, res as any, next as any);

  // 404, not 403: a row outside the admin set is answered the same way as a row
  // that is not there, so the operator is not told which ids exist.
  expect(res.status).not.toHaveBeenCalled();
  expect(next.mock.calls[0][0]?.statusCode ?? next.mock.calls[0][0]?.status).toBe(404);
  expect(row.status).toBe("Unread");
});

it("leaves a request with no admin identity alone", async () => {
  // Cookies only, buyer signed in, no admin anywhere: isAdmin refuses, and
  // nothing about the buyer's identity is rewritten on the way out.
  const req: any = { role: "user", user: { id: "buyer-1", role: "user" } };
  const next = jest.fn();
  isAdmin(req, makeRes() as any, next);
  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
  expect(req.user).toMatchObject({ id: "buyer-1" });
});

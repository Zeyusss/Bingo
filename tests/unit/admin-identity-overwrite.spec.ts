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
// of those: it compares `req.user.id` against the notification's receiver, so
// the operator was refused their own notification.
import { isAdmin } from "@packages/middleware/authorizeRoles";
import { markNotificationAsRead } from "../../apps/admin-service/src/controllers/admin/notifications";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    notifications: { findUnique: jest.fn(), update: jest.fn() },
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
  params: { notificationId: "64b7f0f0f0f0f0f0f0f0f0f0" },
});

beforeEach(() => {
  jest.clearAllMocks();
  db.notifications.update.mockResolvedValue({});
});

it("lets the operator mark their own notification read, not the buyer's", async () => {
  const req: any = bearerCaseRequest();
  const guardNext = jest.fn();
  isAdmin(req, makeRes() as any, guardNext);
  expect(guardNext).toHaveBeenCalledWith();
  // The guard's job: the actor is the admin.
  expect(req.user).toMatchObject({ id: "admin-1" });

  db.notifications.findUnique.mockResolvedValue({
    id: req.params.notificationId,
    receiverId: "admin-1",
    status: "Unread",
  });

  const res = makeRes();
  await markNotificationAsRead(req, res as any, jest.fn() as any);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(db.notifications.update).toHaveBeenCalledTimes(1);
});

it("still refuses a notification addressed to the buyer", async () => {
  const req: any = bearerCaseRequest();
  isAdmin(req, makeRes() as any, jest.fn());

  db.notifications.findUnique.mockResolvedValue({
    id: req.params.notificationId,
    receiverId: "buyer-1",
    status: "Unread",
  });

  const res = makeRes();
  await markNotificationAsRead(req, res as any, jest.fn() as any);

  expect(res.status).toHaveBeenCalledWith(403);
  expect(db.notifications.update).not.toHaveBeenCalled();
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

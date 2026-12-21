// Clicking a row on the admin notification list.
//
// The list shows every admin's notifications, and "mark all read" and both
// deletes accept that whole set. Marking a single one read compared against
// `req.user.id`, so a row another admin's action put on the operator's list
// answered 403 - the operator saw the row, could delete it, could clear it with
// "mark all read", and could not click it.
//
// The mock is a small notifications collection that answers the filters the
// controller builds, so "which rows moved" is a real answer rather than a
// jest.fn that agrees with whatever it is told.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findMany: jest.fn() },
    notifications: { findUnique: jest.fn(), updateMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { markNotificationAsRead } from "../../apps/admin-service/src/controllers/admin/notifications";

const db = prisma as any;
const notificationId = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const install = (rows: Array<{ id: string; receiverId: string; status: string }>) => {
  const store = rows.map((r) => ({ ...r }));
  db.users.findMany.mockResolvedValue([{ id: "admin-1" }, { id: "admin-2" }]);
  // Mongo's answer to the filter, not the test's. An absent `receiverId`
  // constrains nothing, so a filter that matches every row matches every row -
  // the mock cannot agree with a filter that quietly matches nothing, which is
  // the shape of the bug this file exists to catch.
  db.notifications.updateMany.mockImplementation(async ({ where, data }: any) => {
    const hit = store.filter((r) => {
      if (r.id !== where.id) return false;
      const filter = where.receiverId;
      if (filter === undefined) return true;
      if (filter && typeof filter === "object" && Array.isArray(filter.in)) {
        return filter.in.includes(r.receiverId);
      }
      return filter === r.receiverId;
    });
    hit.forEach((r) => Object.assign(r, data));
    return { count: hit.length };
  });
  db.notifications.findUnique.mockImplementation(async ({ where }: any) =>
    store.find((r) => r.id === where.id) ?? null
  );
  return store;
};

const call = async () => {
  const res = makeRes();
  const next = jest.fn();
  await markNotificationAsRead(
    { user: { id: "admin-1", role: "admin" }, params: { notificationId } } as any,
    res as any,
    next as any,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
});

it("marks the reader's own row and leaves a row another admin's action put on the list", async () => {
  // admin-2's row: admin-1 is not shown it, so admin-1's click does not reach it.
  const other = install([{ id: notificationId, receiverId: "admin-2", status: "Unread" }]);

  const refused = await call();

  expect(refused.next).toHaveBeenCalledTimes(1);
  expect(refused.next.mock.calls[0][0]?.statusCode ?? refused.next.mock.calls[0][0]?.status).toBe(404);
  expect(other[0].status).toBe("Unread");

  // admin-1's own row: marked, and the where shape pinned, because the 404 cases cannot tell
  // "the filter excluded the row" from "the filter matched nothing" - both answer 404.
  jest.clearAllMocks();
  const own = install([{ id: notificationId, receiverId: "admin-1", status: "Unread" }]);

  const marked = await call();

  expect(marked.next).not.toHaveBeenCalled();
  expect(marked.res.status).toHaveBeenCalledWith(200);
  expect(own[0].status).toBe("Read");
  expect(db.notifications.updateMany.mock.calls[0][0].where).toEqual({
    id: notificationId,
    receiverId: "admin-1",
  });
});

it("answers 404, not 403, for a row that is not an admin notification", async () => {
  const store = install([{ id: notificationId, receiverId: "buyer-1", status: "Unread" }]);

  const { res, next } = await call();

  expect(res.status).not.toHaveBeenCalledWith(403);
  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0]?.statusCode ?? next.mock.calls[0][0]?.status).toBe(404);
  expect(store[0].status).toBe("Unread");
});

it("answers 404 for a row that is not there", async () => {
  install([]);

  const { next } = await call();

  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0]?.statusCode ?? next.mock.calls[0][0]?.status).toBe(404);
});

// The admin notification list and "mark all read" must agree on whose rows they
// are talking about.
//
// The list shows every admin's notifications, and so do both admin deletes,
// because a notification is written for one admin and the rest still see it.
// "Mark all read" alone scoped to `req.user.id`, so an operator pressed it, their
// own unread count cleared, and the list they were looking at still showed the
// other admins' rows as unread.
//
// The mock below is a small notifications collection that answers the filters the
// controllers build, instead of a jest.fn returning whatever the test wants: a
// mock that ignores `where` cannot tell whose rows moved.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findMany: jest.fn() },
    notifications: {
      findMany: jest.fn(),
      count: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  getAllNotifications,
  markAllNotificationsAsRead,
} from "../../apps/admin-service/src/controllers/admin/notifications";

const db = prisma as any;

type Row = { id: string; receiverId: string; status: string; createdAt: number; title: string; message: string; redirect_link: string | null; creatorId: string };

const row = (id: string, receiverId: string, status: string, createdAt: number): Row => ({
  id,
  receiverId,
  status,
  createdAt,
  title: `title ${id}`,
  message: `message ${id}`,
  redirect_link: null,
  creatorId: "system",
});

// Enough of Mongo's answer to these two filters to tell whose rows moved.
const matches = (where: any, r: Row): boolean => {
  if (where.receiverId !== undefined) {
    const filter = where.receiverId;
    if (filter && typeof filter === "object" && Array.isArray(filter.in)) {
      if (!filter.in.includes(r.receiverId)) return false;
    } else if (filter !== r.receiverId) {
      return false;
    }
  }
  if (where.status !== undefined && where.status !== r.status) return false;
  return true;
};

const install = (rows: Row[]) => {
  const store = rows.map((r) => ({ ...r }));
  db.users.findMany.mockResolvedValue([{ id: "admin-1" }, { id: "admin-2" }]);
  db.notifications.findMany.mockImplementation(async ({ where }: any) =>
    store.filter((r) => matches(where ?? {}, r)).sort((a, b) => b.createdAt - a.createdAt)
  );
  db.notifications.count.mockImplementation(async ({ where }: any) =>
    store.filter((r) => matches(where ?? {}, r)).length
  );
  db.notifications.updateMany.mockImplementation(async ({ where, data }: any) => {
    const hit = store.filter((r) => matches(where ?? {}, r));
    hit.forEach((r) => Object.assign(r, data));
    return { count: hit.length };
  });
  return store;
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
});

it("clears the reader's unread rows, and leaves another admin's alone", async () => {
  // admin-1 is acting. n2 belongs to admin-2 and is on the list admin-1 sees.
  const store = install([
    row("n1", "admin-1", "Unread", 3),
    row("n2", "admin-2", "Unread", 2),
    row("n3", "admin-2", "Read", 1),
  ]);

  const res = makeRes();
  await markAllNotificationsAsRead(
    { user: { id: "admin-1", role: "admin" } } as any,
    res as any,
    jest.fn() as any,
  );
  expect(res.status).toHaveBeenCalledWith(200);

  // What the operator sees next has nothing unread on it.
  const listRes = makeRes();
  await getAllNotifications(
    { user: { id: "admin-1", role: "admin" }, query: {} } as any,
    listRes as any,
    jest.fn() as any,
  );
  const payload = listRes.json.mock.calls[0][0];
  expect(payload.meta.unreadCount).toBe(0);
  expect(payload.meta.totalNotifications).toBe(1);
  // The reader's own row is the one that moved; another admin's unread row is untouched, which is
  // the whole point - one admin's click used to mark every other admin's notices read.
  expect(store.find((r) => r.id === "n1")?.status).toBe("Read");
  expect(store.find((r) => r.id === "n2")?.status).toBe("Unread");
});

it("does not mark a buyer's notification read", async () => {
  // The filter is the admin ids, not "every notification": a buyer's own rows
  // live in the same collection.
  const store = install([
    row("n1", "admin-1", "Unread", 1),
    row("b1", "buyer-1", "Unread", 2),
  ]);

  await markAllNotificationsAsRead(
    { user: { id: "admin-1", role: "admin" } } as any,
    makeRes() as any,
    jest.fn() as any,
  );

  expect(store.find((r) => r.id === "n1")!.status).toBe("Read");
  expect(store.find((r) => r.id === "b1")!.status).toBe("Unread");
});

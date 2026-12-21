// The number the admin page promises before it deletes, and the rows the delete takes, have to
// be counted by the same predicate.
//
// `notifications.status` is a plain String with a default and no enum, so "Read" and "Unread"
// are two values it can hold, not the only two. A page that promised `total - unread` said
// "Delete 3 read notifications" over rows Read, Seen, Unread, Read, and the delete - which is
// `status: "Read"` - took 2. The counter is the delete's own predicate now, and it is counted
// outside the list's own filters because the button deletes the whole set.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findMany: jest.fn() },
    notifications: { findMany: jest.fn(), count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getAllNotifications } from "../../apps/admin-service/src/controllers/admin/notifications";

const db = prisma as any;

type Row = { id: string; receiverId: string; status: string; createdAt: number };

const rows: Row[] = [
  { id: "n1", receiverId: "admin-1", status: "Read", createdAt: 4 },
  { id: "n2", receiverId: "admin-1", status: "Seen", createdAt: 3 },
  { id: "n3", receiverId: "admin-2", status: "Unread", createdAt: 2 },
  { id: "n4", receiverId: "admin-2", status: "Read", createdAt: 1 },
];

// The filters these controllers build, honoured rather than ignored: a count that answers
// whatever it is asked cannot tell whose rows moved, and it is the count under test here.
const matches = (where: any, r: Row): boolean => {
  if (typeof where?.receiverId === "string" && where.receiverId !== r.receiverId) return false;
  if (where?.receiverId?.in && !where.receiverId.in.includes(r.receiverId)) return false;
  if (where?.status !== undefined && where.status !== r.status) return false;
  return true;
};

const install = (store: Row[]) => {
  db.users.findMany.mockResolvedValue([{ id: "admin-1" }, { id: "admin-2" }]);
  db.notifications.findMany.mockImplementation(async (args: any) =>
    store.filter((r) => matches(args?.where, r)).slice(0, args?.take ?? 20),
  );
  db.notifications.count.mockImplementation(async (args: any) =>
    store.filter((r) => matches(args?.where, r)).length,
  );
};

const res = () => {
  const r: any = {};
  r.status = jest.fn().mockReturnValue(r);
  r.json = jest.fn().mockReturnValue(r);
  return r;
};

beforeEach(() => jest.clearAllMocks());

it("counts the rows the delete takes, not every row that is not unread", async () => {
  install(rows);
  const response = res();

  await getAllNotifications({ user: { id: "admin-1" }, query: { page: "1", limit: "10" } } as any, response, jest.fn());

  const meta = response.json.mock.calls[0][0].meta;
  // admin-1 holds two rows - Read and Seen - and the delete takes only the Read one. The Seen row is
  // the whole point of the predicate: total - unread would say 2, the delete takes 1.
  expect(meta.totalNotifications).toBe(2);
  expect(meta.unreadCount).toBe(0);
  expect(meta.readCount).toBe(1);
});

it("counts outside the list's own status filter, because the button deletes the whole set", async () => {
  install(rows);
  const response = res();

  await getAllNotifications({ user: { id: "admin-1" }, query: { page: "1", limit: "10", status: "Unread" } } as any, response, jest.fn());

  const body = response.json.mock.calls[0][0];
  // The page of rows is the filtered one - none of admin-1's rows is Unread - and the number the
  // button would delete is counted outside that filter, over the same reader's rows.
  expect(body.data).toHaveLength(0);
  expect(body.meta.readCount).toBe(1);
});

it("shows a reader their own row while every admin's row stays in the collection", async () => {
  // The close condition for the reader scope: three admins, one notice each. Each reader sees one
  // row; the collection still holds all three, so nothing was deleted to make the screen agree.
  const three: Row[] = [
    { id: "n1", receiverId: "admin-1", status: "Unread", createdAt: 3 },
    { id: "n2", receiverId: "admin-2", status: "Unread", createdAt: 2 },
    { id: "n3", receiverId: "admin-3", status: "Unread", createdAt: 1 },
  ];
  install(three);
  const response = res();

  await getAllNotifications({ user: { id: "admin-2" }, query: { page: "1", limit: "10" } } as any, response, jest.fn());

  const body = response.json.mock.calls[0][0];
  expect(body.data).toHaveLength(1);
  expect(body.data[0].id).toBe("n2");
  expect(three).toHaveLength(3);
  expect(db.notifications.findMany.mock.calls[0][0].where).toEqual({ receiverId: "admin-2" });
});

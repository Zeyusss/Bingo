// The number the buyer's page promises before it deletes, and the rows the delete takes, have to
// be counted by the same predicate.
//
// The button's guard used to be `totalNotifications - unreadCount`, which is the filtered list's
// arithmetic: with a status filter on, `totalNotifications` counts the filter's rows, so the guard
// described a set the delete never touches. And `notifications.status` is a plain String with no
// enum, so a row holding "Seen" is neither Read nor Unread and the difference promised a number the
// delete would not take. The counter is the delete's own predicate now - this user's rows whose
// status is exactly "Read" - counted outside the list's filters, because the button deletes the
// whole set rather than the page.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    notifications: { findMany: jest.fn(), count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getUserNotifications } from "../../apps/admin-service/src/controllers/admin/notifications";

const db = prisma as any;

type Row = { id: string; receiverId: string; status: string };

const rows: Row[] = [
  { id: "n1", receiverId: "buyer-1", status: "Read" },
  { id: "n2", receiverId: "buyer-1", status: "Seen" },
  { id: "n3", receiverId: "buyer-1", status: "Unread" },
  { id: "n4", receiverId: "buyer-1", status: "Read" },
  { id: "n5", receiverId: "buyer-2", status: "Read" },
];

const matches = (where: any, r: Row): boolean => {
  if (where?.receiverId && where.receiverId !== r.receiverId) return false;
  if (where?.status !== undefined && where.status !== r.status) return false;
  return true;
};

const install = (store: Row[]) => {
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

const call = async (query: any) => {
  const response = res();
  await getUserNotifications({ user: { id: "buyer-1" }, query } as any, response, jest.fn());
  return response.json.mock.calls[0][0];
};

beforeEach(() => jest.clearAllMocks());

it("counts this buyer's read rows, not every row that is not unread", async () => {
  install(rows);
  const body = await call({ page: "1", limit: "10" });
  expect(body.meta.totalNotifications).toBe(4);
  expect(body.meta.unreadCount).toBe(1);
  expect(body.meta.readCount).toBe(2);
});

it("keeps the count the delete's even when the list is filtered to rows it does not take", async () => {
  install(rows);
  const body = await call({ page: "1", limit: "10", status: "Unread" });
  expect(body.meta.totalNotifications).toBe(1);
  expect(body.meta.readCount).toBe(2);
});

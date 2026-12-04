// Deleting a buyer used to soft-delete every one of their orders, Paid ones
// included: the seller lost the order with no refund, no notice and no stock
// release, and the buyer could not cancel it afterwards.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { update: jest.fn() },
    orders: { updateMany: jest.fn() },
  },
}));
jest.mock("../../apps/admin-service/src/utils/name-email", () => ({
  checkNameEmail: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { deleteUser, restoreUser, updateUser } from "../../apps/admin-service/src/controllers/admin/users";

const db = prisma as any;
const uid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.users.update.mockResolvedValue({});
  db.orders.updateMany.mockResolvedValue({ count: 0 });
});

describe("deleteUser", () => {
  it("soft-deletes the user and leaves their orders alone", async () => {
    const res = makeRes();
    await deleteUser({ params: { userId: uid } } as any, res, jest.fn());

    expect(db.users.update).toHaveBeenCalledWith({
      where: { id: uid },
      data: { isDeleted: true, deletedAt: expect.any(Date) },
    });
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("rejects a malformed id before touching anything", async () => {
    const res = makeRes();
    await deleteUser({ params: { userId: "nope" } } as any, res, jest.fn());

    expect(db.users.update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe("restoreUser", () => {
  it("restores the user and leaves their orders exactly as they are", async () => {
    const res = makeRes();
    await restoreUser({ params: { userId: uid } } as any, res, jest.fn());

    expect(db.users.update).toHaveBeenCalledWith({
      where: { id: uid },
      data: { isDeleted: false, deletedAt: null },
    });
    // An unfiltered restore used to bring back the abandoned orders the
    // lifecycle cron had retired.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});

describe("an admin acting on their own account", () => {
  it("cannot delete it", async () => {
    const res = makeRes();
    await deleteUser({ params: { userId: uid }, admin: { id: uid } } as any, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toMatch(/own account/);
    expect(db.users.update).not.toHaveBeenCalled();
  });

  it("cannot block it, but can unblock it and can still delete another user", async () => {
    const { blockUser } = require("../../apps/admin-service/src/controllers/admin/users");
    const res = makeRes();
    await blockUser({ params: { userId: uid }, body: { isBlocked: true }, admin: { id: uid } } as any, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.users.update).not.toHaveBeenCalled();

    const other = makeRes();
    await deleteUser({ params: { userId: uid }, admin: { id: "64b7f0f0f0f0f0f0f0f0f0f1" } } as any, other, jest.fn());
    expect(other.status).toHaveBeenCalledWith(200);
  });
});

describe("admin cannot demote themselves", () => {
  const call = async (role: string, actingId = uid) => {
    const res = makeRes();
    await updateUser({ params: { userId: uid }, body: { role }, admin: { id: actingId } } as any, res, jest.fn());
    return res;
  };
  it("refuses a role change on their own account", async () => {
    const res = await call("user");
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.users.update).not.toHaveBeenCalled();
  });
  it("still lets an admin change someone else's role", async () => {
    db.users.findUnique = jest.fn().mockResolvedValue({ name: "n", email: "e", role: "user" });
    const res = await call("admin", "64b7f0f0f0f0f0f0f0f0f0f1");
    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(db.users.update).toHaveBeenCalled();
  });
});

it("a role that is not user or admin is a 400, not a database error", async () => {
  const res = makeRes();
  await updateUser({ params: { userId: uid }, body: { role: "seller" }, admin: { id: "64b7f0f0f0f0f0f0f0f0f0f1" } } as any, res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(400);
  expect(db.users.update).not.toHaveBeenCalled();
});

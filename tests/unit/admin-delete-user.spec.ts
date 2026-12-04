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
import { deleteUser, restoreUser } from "../../apps/admin-service/src/controllers/admin/users";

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

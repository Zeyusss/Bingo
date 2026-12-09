// Row 954: user.delete and user.restore wrote an audit row with the target's id
// and nothing else, so the log stream said "an account was deleted" without
// naming which one. user.update already carries the email as the label; these
// two did not, which made the two most destructive user actions the two least
// legible in the log.
//
// The label goes to the log stream only: the durable audit row keeps ids and
// fixed words, and that is unchanged here.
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
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import {
  deleteUser,
  restoreUser,
} from "../../apps/admin-service/src/controllers/admin/users";

const db = prisma as any;
const audit = auditAdminAction as jest.Mock;
const uid = "64b7f0f0f0f0f0f0f0f0f0f0";
const email = "buyer@example.com";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.users.update.mockResolvedValue({ id: uid, email });
  db.orders.updateMany.mockResolvedValue({ count: 0 });
});

it("names the deleted account in the audit log", async () => {
  await deleteUser({ params: { userId: uid } } as any, makeRes(), jest.fn());

  expect(audit).toHaveBeenCalledWith(
    expect.anything(),
    "user.delete",
    { type: "user", id: uid, label: email },
  );
});

it("names the restored account in the audit log", async () => {
  await restoreUser({ params: { userId: uid } } as any, makeRes(), jest.fn());

  expect(audit).toHaveBeenCalledWith(
    expect.anything(),
    "user.restore",
    { type: "user", id: uid, label: email },
  );
});

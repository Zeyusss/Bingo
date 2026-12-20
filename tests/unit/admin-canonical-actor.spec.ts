jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { users: { update: jest.fn(), findUnique: jest.fn() } },
}));
jest.mock("@packages/libs/logs/send-logs", () => ({ sendLog: jest.fn() }));
jest.mock("@packages/libs/audit/audit-log", () => ({
  writeAuditLog: jest.fn(), safeAuditMetadata: (value: unknown) => value,
}));

import { isAdmin } from "@packages/middleware/authorizeRoles";
import prisma from "@packages/libs/prisma";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import { blockUser, deleteUser, updateUser } from "../../apps/admin-service/src/controllers/admin/users";

const id = "64b7f0f0f0f0f0f0f0f0f0f0";
const response = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// First run the real guard on the mixed buyer-cookie/admin-bearer state.
// After it normalizes the operator, handlers must only read that identity.
const normalizedRequest = (body = {}) => {
  const req: any = {
    role: "user", user: { id: "buyer", role: "user" },
    admin: { id, role: "admin" }, params: { userId: id }, body,
    // The operator's session proved a code; isAdmin refuses one that has not.
    authMethods: { [id]: ["pwd", "totp"] },
  };
  const next = jest.fn();
  isAdmin(req, response(), next);
  expect(next).toHaveBeenCalledWith();
  expect(req.user.id).toBe(id);
  Object.defineProperty(req, "admin", { get: () => { throw new Error("secondary identity read after normalization"); } });
  return req;
};

beforeEach(() => jest.clearAllMocks());

it("audits the normalized operator without reading the secondary identity", async () => {
  await auditAdminAction(normalizedRequest(), "user.block", { type: "user", id: "target" });
  expect(writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ actorId: id }));
});

it.each([
  ["block", blockUser, { isBlocked: true }],
  ["delete", deleteUser, {}],
  ["demote", updateUser, { role: "user" }],
])("still refuses self-%s using only the normalized operator", async (_name, handler, body) => {
  const res = response();
  const next = jest.fn();
  await (handler as any)(normalizedRequest(body as any), res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(400);
  expect((prisma as any).users.update).not.toHaveBeenCalled();
});

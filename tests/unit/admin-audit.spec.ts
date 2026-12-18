import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));

// No admin action left an audit entry: who blocked a seller, who deleted a user,
// who revoked a verification was unrecoverable.
jest.mock("@packages/libs/logs/send-logs", () => ({ sendLog: jest.fn().mockResolvedValue(undefined) }));
// The real audit module, with its write swappable: the admin path is the one
// where a rejecting write would reach a controller that has already committed
// the change, so the guard around it has to be provable.
jest.mock("@packages/libs/audit/audit-log", () => {
  const actual = jest.requireActual("@packages/libs/audit/audit-log");
  return { ...actual, writeAuditLog: jest.fn(actual.writeAuditLog) };
});
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn(), update: jest.fn() },
    sellers: { findUnique: jest.fn(), update: jest.fn() },
    shops: { update: jest.fn() },
    products: { updateMany: jest.fn() },
    orders: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    audit_logs: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}));

import { sendLog } from "@packages/libs/logs/send-logs";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import prisma from "@packages/libs/prisma";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import { blockUser, deleteUser, updateUser } from "../../apps/admin-service/src/controllers/admin/users";
import { blockSeller } from "../../apps/admin-service/src/controllers/admin/sellers";

const db = prisma as any;
const id = "64b7f0f0f0f0f0f0f0f0f0f0";
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation((cb: any) => cb(transactionView(db)));
  db.users.update.mockResolvedValue({ id, email: "u@example.com" });
  db.sellers.update.mockResolvedValue({ id, email: "s@example.com", isBlocked: true });
  db.sellers.findUnique.mockResolvedValue({ id, isBlocked: false });
  db.audit_logs.create.mockResolvedValue({});
});

it("writes an entry naming the admin, the action and the target", async () => {
  await auditAdminAction(
    { user: { id: "admin-1" }, requestId: "req-1" },
    "user.block",
    { type: "user", id, label: "u@example.com" },
    { reason: "spam" },
  );

  expect(sendLog).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "Admin action: user.block",
      source: "admin-service",
      userId: "admin-1",
      metadata: expect.objectContaining({
        adminId: "admin-1",
        targetType: "user",
        targetId: id,
        targetLabel: "u@example.com",
        reason: "spam",
      }),
    }),
  );
});

it("never fails the action when the log pipeline is down", async () => {
  (sendLog as jest.Mock).mockRejectedValueOnce(new Error("kafka down"));
  const sink = jest.spyOn(console, "error").mockImplementation(() => {});

  await expect(
    auditAdminAction({ user: { id: "a1" } }, "user.delete", { type: "user", id }),
  ).resolves.toBeUndefined();

  // And the one line an operator sees names the copy, not the row: the row was
  // written fine.
  expect(sink.mock.calls[0][0]).toContain("Failed to send the audit log copy");
  sink.mockRestore();
});

it("reports a rejecting write instead of handing it to the controller", async () => {
  // The guard has to sit on this path: the controller has already committed the
  // change, so a rejection here used to become a 500 for a block that happened.
  (writeAuditLog as jest.Mock).mockRejectedValueOnce(new Error("boom"));
  const sink = jest.spyOn(console, "error").mockImplementation(() => {});

  await expect(
    auditAdminAction({ user: { id: "a1" } }, "user.block", { type: "user", id }),
  ).resolves.toBeUndefined();

  expect(sink.mock.calls[0][0]).toContain("Failed to write audit log");
  sink.mockRestore();
});

it("never fails the action when the trail write fails and the sink is dead too", async () => {
  // The durable row is the trail. A database hiccup there used to reach the
  // console.error sink, and a sink that throws - an EPIPE on a pipe whose reader
  // has gone - threw out of the write. These controllers await it before they
  // respond, so that was a 500 for a block that had already happened.
  db.audit_logs.create.mockRejectedValueOnce(new Error("db down"));
  const sink = jest.spyOn(console, "error").mockImplementation(() => {
    throw new Error("EPIPE");
  });

  await expect(
    auditAdminAction({ user: { id: "a1" } }, "user.delete", { type: "user", id }),
  ).resolves.toBeUndefined();

  expect(db.audit_logs.create).toHaveBeenCalledTimes(1);
  sink.mockRestore();
});

it("records a user block and a user deletion", async () => {
  await blockUser({ params: { userId: id }, body: { isBlocked: true }, user: { id: "a1" } } as any, makeRes(), jest.fn());
  await deleteUser({ params: { userId: id }, user: { id: "a1" } } as any, makeRes(), jest.fn());

  const actions = (sendLog as jest.Mock).mock.calls.map((c) => c[0].metadata.action);
  expect(actions).toEqual(["user.block", "user.delete"]);
});

it("records a seller block", async () => {
  const next = jest.fn();
  await blockSeller({ params: { sellerId: id }, user: { id: "a1" } } as any, makeRes(), next);
  expect(next).not.toHaveBeenCalled();

  expect(sendLog).toHaveBeenCalledWith(
    expect.objectContaining({ metadata: expect.objectContaining({ action: "seller.block", targetId: id }) }),
  );
});

describe("updateUser", () => {
  it("records a role change with the before and after", async () => {
    db.users.findUnique.mockResolvedValue({ name: "A", email: "u@example.com", role: "user" });
    db.users.update.mockResolvedValue({ id, email: "u@example.com", role: "admin" });

    await updateUser(
      { user: { id: "admin-1" }, params: { userId: id }, body: { role: "admin" } } as any,
      makeRes(),
      jest.fn(),
    );

    expect(sendLog).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Admin action: user.update",
        metadata: expect.objectContaining({
          adminId: "admin-1",
          targetId: id,
          changedFields: ["role"],
          roleFrom: "user",
          roleTo: "admin",
        }),
      }),
    );
  });

  it("names changed fields but not the personal values", async () => {
    db.users.findUnique.mockResolvedValue({ name: "A", email: "old@example.com", role: "user" });
    db.users.update.mockResolvedValue({ id, email: "new@example.com", role: "user" });

    await updateUser(
      { user: { id: "admin-1" }, params: { userId: id }, body: { email: "new@example.com" } } as any,
      makeRes(),
      jest.fn(),
    );

    const meta = (sendLog as jest.Mock).mock.calls[0][0].metadata;
    expect(meta.changedFields).toEqual(["email"]);
    expect(meta.roleFrom).toBeUndefined();
  });
});

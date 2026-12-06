// Who an admin notification is written for.
//
// Every admin notification resolved its recipient with a bare
// `findFirst({ where: { role: "admin" } })`, so the receiver was whichever admin
// document Mongo returned first - a different person between calls, and nobody
// once that account was deleted or demoted. The suites could not see it: they
// stub `users.findFirst` to answer `{ id: "admin-1" }` whatever the arguments,
// so a query with no order at all passed every one of them.
import { adminRecipient, adminRecipientId } from "../../packages/libs/notify/admins";
import prisma from "@packages/libs/prisma";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { users: { findFirst: jest.fn() } },
}));

const db = prisma as any;

beforeEach(() => {
  jest.clearAllMocks();
});

describe("the admin an admin notification is written for", () => {
  it("asks for the oldest admin, not whatever Mongo returns first", async () => {
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });

    await adminRecipientId();

    expect(db.users.findFirst).toHaveBeenCalledWith({
      where: { role: "admin" },
      select: { id: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  });

  it("hands the call sites the id in the shape they already use", async () => {
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });

    await expect(adminRecipient()).resolves.toEqual({ id: "admin-1" });
  });

  // With no admin the write used to be skipped with no trace at all.
  it("says so when there is no admin to notify, instead of skipping silently", async () => {
    db.users.findFirst.mockResolvedValue(null);
    const logger = { error: jest.fn() };

    await expect(adminRecipient(logger)).resolves.toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("No admin account"));
  });
});

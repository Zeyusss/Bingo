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

// Two admins is the case the old query could not answer the same way twice:
// findFirst with no order is whichever document Mongo returns first, which can
// differ between calls. The order is on the query, so the answer does not move.
describe("with more than one admin account", () => {
  it("picks the same admin on every call", async () => {
    const admins = [
      { id: "admin-old", createdAt: new Date("2025-01-01T00:00:00Z") },
      { id: "admin-new", createdAt: new Date("2026-06-01T00:00:00Z") },
    ];
    // Mongo applies the order the query asks for; this applies the same rule.
    db.users.findFirst.mockImplementation(async ({ orderBy }: any) => {
      const sorted = [...admins].sort((a, b) =>
        orderBy?.[0]?.createdAt === "asc" ? a.createdAt.getTime() - b.createdAt.getTime() : 0,
      );
      return sorted[0];
    });

    const first = await adminRecipientId();
    const second = await adminRecipientId();

    expect(first).toBe("admin-old");
    expect(second).toBe(first);
  });
});

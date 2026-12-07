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
  // findFirst is here so this spec says something on the tree before the fix as
// well as after it: it answers the way the old query did - the oldest admin,
// flags ignored - so the deleted-admin case fails there for the reason the
// defect exists rather than on a missing mock.
  default: { users: { findMany: jest.fn(), findFirst: jest.fn() } },
}));

const db = prisma as any;

// Both shapes answer from the same rows: findMany for the fix, findFirst for the
// tree before it, which is the only difference the fix makes.
const rows = (list: any[]) => {
  db.users.findMany.mockResolvedValue(list);
  db.users.findFirst.mockImplementation(async ({ orderBy }: any) =>
    [...list].sort((a, b) =>
      orderBy?.[0]?.createdAt === "asc"
        ? (a.createdAt?.getTime?.() ?? 0) - (b.createdAt?.getTime?.() ?? 0)
        : 0,
    )[0] ?? null,
  );
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe("the admin an admin notification is written for", () => {
  it("asks for the oldest admin, and reads the flags so it can skip the ones who cannot act", async () => {
    db.users.findFirst.mockResolvedValue({ id: "admin-1", isDeleted: false, isBlocked: false });

    await adminRecipientId();

    expect(db.users.findFirst).toHaveBeenCalledWith({
      where: { role: "admin" },
      select: { id: true, isDeleted: true, isBlocked: true },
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
    db.users.findFirst.mockImplementation(async ({ orderBy }: any) =>
      [...admins].sort((a, b) =>
        orderBy?.[0]?.createdAt === "asc" ? a.createdAt.getTime() - b.createdAt.getTime() : 0,
      )[0],
    );

    const first = await adminRecipientId();
    const second = await adminRecipientId();

    expect(first).toBe("admin-old");
    expect(second).toBe(first);
  });
});

// The ordering half of this rule was fixed and the deleted half was not: a
// soft-deleted admin keeps its role, so it stayed the oldest "admin" and won
// every pick - and the row landed in an inbox the admin list no longer unions.
// The instrument wrote, the test read the row, and nobody who could act on it
// ever saw it.
describe("an admin who can no longer act", () => {
  it("is skipped when it is the oldest, so the live admin receives the notification", async () => {
    rows([
      { id: "admin-deleted", createdAt: new Date("2024-01-01T00:00:00Z"), isDeleted: true, isBlocked: false },
      { id: "admin-live", createdAt: new Date("2026-01-01T00:00:00Z"), isDeleted: false, isBlocked: false },
    ]);

    await expect(adminRecipientId()).resolves.toBe("admin-live");
  });

  it("is skipped when it is blocked, which is a separate column from deleted", async () => {
    rows([
      { id: "admin-blocked", createdAt: new Date("2024-01-01T00:00:00Z"), isDeleted: false, isBlocked: true },
      { id: "admin-live", createdAt: new Date("2026-01-01T00:00:00Z"), isDeleted: false, isBlocked: false },
    ]);

    await expect(adminRecipientId()).resolves.toBe("admin-live");
  });

  it("still reads a row written before the flags existed as active", async () => {
    rows([
      { id: "admin-legacy", createdAt: new Date("2024-01-01T00:00:00Z") },
      { id: "admin-live", createdAt: new Date("2026-01-01T00:00:00Z"), isDeleted: false, isBlocked: false },
    ]);

    await expect(adminRecipientId()).resolves.toBe("admin-legacy");
  });

  it("answers with nobody when every admin is deleted or blocked", async () => {
    rows([
      { id: "admin-deleted", isDeleted: true },
      { id: "admin-blocked", isBlocked: true },
    ]);

    await expect(adminRecipientId()).resolves.toBeNull();
  });
});

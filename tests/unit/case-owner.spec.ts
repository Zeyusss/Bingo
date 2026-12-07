// Row 693: every case has an admin owner, picked at random when the case opens,
// and an admin can hand it to another admin. The owner is accountability, not
// authority - so the tests here check the field and the event, and the release
// tests live with the money path.
import { pickCaseOwner } from "../../apps/order-service/src/utils/case-owner";

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn() },
    case_events: { create: jest.fn() },
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn() },
    users: { findFirst: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

const prisma = require("@packages/libs/prisma").default;
const { reassignCase } = require("../../apps/order-service/src/controllers/order/cases");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};

beforeEach(() => {
  jest.clearAllMocks();
  // The target lookup must carry role: "admin". A fake that answers whatever it
  // is asked cannot tell a filtered query from an unfiltered one, so this one
  // only returns a row when the where carries the filter - dropping it from the
  // query makes the happy path fail for the right reason.
  prisma.users.findFirst.mockImplementation(async (args: any) =>
    args?.where?.role === "admin" && args?.where?.id ? { id: args.where.id } : null,
  );
});

// Same idea for the pool: only a query that asks for admins gets admins back.
const adminDb = (rows: Array<{ id: string }>) => ({
  users: {
    findMany: jest.fn(async (args: any) => (args?.where?.role === "admin" ? rows : [])),
  },
});

describe("picking an owner for a new case", () => {
  it("picks one admin from the pool at random, not the first every time", async () => {
    const db = adminDb([{ id: "a" }, { id: "b" }, { id: "c" }]);

    expect(await pickCaseOwner(db, () => 0)).toBe("a");
    expect(await pickCaseOwner(db, () => 0.5)).toBe("b");
    // The last bucket must not read past the end of the pool.
    expect(await pickCaseOwner(db, () => 0.999)).toBe("c");
    expect(await pickCaseOwner(db, () => 1)).toBe("c");
  });

  it("leaves a case unowned rather than failing the open when there is no admin", async () => {
    const db = adminDb([]);
    expect(await pickCaseOwner(db, () => 0)).toBeNull();
  });

  it("leaves a case unowned rather than failing the open when the pool cannot be read", async () => {
    const db = { users: { findMany: jest.fn().mockRejectedValue(new Error("users read failed")) } };
    expect(await pickCaseOwner(db, () => 0)).toBeNull();
  });
});

describe("reassigning a case", () => {
  // Real ObjectId shapes: the handler answers 400 for anything else, which is its
  // own test below.
  const CASE_ID = "a".repeat(24);
  const OWNER = "b".repeat(24);
  const OTHER = "c".repeat(24);
  const BUYER = "d".repeat(24);

  const call = async (body: any, caseRow: any = { id: CASE_ID, ownerAdminId: OWNER, status: "open" }) => {
    prisma.order_cases.findUnique.mockResolvedValue(caseRow);
    const r = res();
    await reassignCase({ params: { id: CASE_ID }, body, user: { id: OTHER } } as any, r, jest.fn());
    return r;
  };

  it("writes the owner and nothing else, and records who changed it", async () => {
    const r = await call({ adminId: OTHER });

    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ reassigned: true, ownerAdminId: OTHER });
    expect(prisma.__tx.order_cases.update).toHaveBeenCalledWith({
      where: { id: CASE_ID },
      data: { ownerAdminId: OTHER },
    });
    expect(prisma.__tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        caseId: CASE_ID,
        kind: "reassigned",
        actorType: "admin",
        actorId: OTHER,
        note: `Owner changed from ${OWNER} to ${OTHER}.`,
      }),
    });
  });

  it("refuses an account that is not an admin", async () => {
    prisma.users.findFirst.mockResolvedValue(null);

    const r = await call({ adminId: BUYER });

    expect(r.status).toHaveBeenCalledWith(409);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a case that does not exist", async () => {
    prisma.order_cases.findUnique.mockResolvedValue(null);
    const r = res();
    await reassignCase({ params: { id: CASE_ID }, body: { adminId: OTHER }, user: { id: OWNER } } as any, r, jest.fn());

    expect(r.status).toHaveBeenCalledWith(404);
  });

  it("does nothing when the case already belongs to that admin", async () => {
    const r = await call({ adminId: OWNER }, { id: CASE_ID, ownerAdminId: OWNER, status: "open" });

    expect(r.json).toHaveBeenCalledWith({ reassigned: false, ownerAdminId: OWNER });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("answers 400 for an id that is not an account id", async () => {
    const r = await call({ adminId: "not-an-object-id" });

    expect(r.status).toHaveBeenCalledWith(400);
    expect(prisma.order_cases.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

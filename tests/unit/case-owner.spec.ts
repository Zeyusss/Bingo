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
    order_cases: { findUnique: jest.fn(), updateMany: jest.fn() },
    users: { findFirst: jest.fn() },
    case_events: { create: jest.fn() },
  };
  // The outer client answers every read as if it were the transaction, and the
  // tests assert it is never asked: a read moved back out of the callback still
  // gets a plausible row here, so only the "not called" assertions catch it.
  const prisma: any = {
    order_cases: { findUnique: jest.fn(async () => ({ id: "outer", ownerAdminId: "outer", status: "open" })) },
    users: { findFirst: jest.fn(async (args: any) => ({ id: args?.where?.id ?? "outer-admin" })) },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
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
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
  // The target lookup must carry role: "admin". A fake that answers whatever it
  // is asked cannot tell a filtered query from an unfiltered one, so this one
  // only returns a row when the where carries the filter - dropping it from the
  // query makes the happy path fail for the right reason.
  // The row comes back with its flags and the code judges them, which is the
  // shape the handler reads: the where carries the role, not the flags.
  prisma.__tx.users.findFirst.mockImplementation(async (args: any) =>
    args?.where?.role === "admin" && args?.where?.id
      ? { id: args.where.id, isDeleted: false, isBlocked: false }
      : null,
  );
});

// Same idea for the pool: only a query that asks for admins gets admins back.
const adminDb = (rows: Array<{ id: string }>) => ({
  users: {
    findMany: jest.fn(async (args: any) => {
      const where = args?.where ?? {};
      if (where.role !== "admin") return [];
      // The flags are matched the way this client matches them on a required
      // Boolean: only a row carrying false satisfies either spelling, and a row
      // with the field absent satisfies neither. A fake that ignores the where
      // would let a clause-shaped regression pass.
      return rows.filter((row: any) => {
        if (where.isBlocked === false && row.isBlocked !== false) return false;
        if (where.isDeleted === false && row.isDeleted !== false) return false;
        if (where.isDeleted?.not === true && row.isDeleted !== false) return false;
        return true;
      });
    }),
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
    prisma.__tx.order_cases.findUnique.mockResolvedValue(caseRow);
    const r = res();
    await reassignCase({ params: { id: CASE_ID }, body, user: { id: OTHER } } as any, r, jest.fn());
    return r;
  };

  it("writes the owner and nothing else, and records who changed it", async () => {
    const r = await call({ adminId: OTHER });

    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ reassigned: true, ownerAdminId: OTHER });
    // A claim, not a blind write: the where carries the owner this request read,
    // so a concurrent reassignment cannot have its own handover overwritten by a
    // later commit that still records the old owner in its event.
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: { id: CASE_ID, ownerAdminId: OWNER },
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
    prisma.__tx.users.findFirst.mockResolvedValue(null);

    const r = await call({ adminId: BUYER });

    expect(r.status).toHaveBeenCalledWith(409);
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.case_events.create).not.toHaveBeenCalled();
  });

  it("refuses a case that does not exist", async () => {
    prisma.__tx.order_cases.findUnique.mockResolvedValue(null);
    const r = res();
    await reassignCase({ params: { id: CASE_ID }, body: { adminId: OTHER }, user: { id: OWNER } } as any, r, jest.fn());

    expect(r.status).toHaveBeenCalledWith(404);
  });

  it("does nothing when the case already belongs to that admin", async () => {
    const r = await call({ adminId: OWNER }, { id: CASE_ID, ownerAdminId: OWNER, status: "open" });

    expect(r.json).toHaveBeenCalledWith({ reassigned: false, ownerAdminId: OWNER });
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.case_events.create).not.toHaveBeenCalled();
  });

  it("answers 400 for an id that is not an account id", async () => {
    const r = await call({ adminId: "not-an-object-id" });

    expect(r.status).toHaveBeenCalledWith(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("reads the case and the target inside the transaction, never on the outer client", async () => {
    // The outer client here answers every read with a plausible row, so a read
    // moved back out of the callback would still produce a 200 and the two
    // assertions below are what notice. This is the race the per-case owner model
    // exists to close: a target checked outside the transaction can be blocked or
    // deleted between the check and the write.
    const r = await call({ adminId: OTHER });

    expect(r.status).toHaveBeenCalledWith(200);
    expect(prisma.__tx.order_cases.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.__tx.users.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.order_cases.findUnique).not.toHaveBeenCalled();
    expect(prisma.users.findFirst).not.toHaveBeenCalled();
  });

  it("answers 400 for a case id that is too short to be an ObjectId", async () => {
    // The case id reaches findUnique before the admin id is used, and a malformed
    // one makes prisma throw, which the catch would turn into a 500 on a route
    // that promises 400/404/409. Neither the read nor the error middleware runs.
    const r = res();
    const next = jest.fn();
    await reassignCase(
      { params: { id: "abc123" }, body: { adminId: OTHER }, user: { id: OTHER } } as any,
      r,
      next,
    );

    expect(r.status).toHaveBeenCalledWith(400);
    expect(prisma.__tx.order_cases.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("refuses to reassign a case that is already decided", async () => {
    const r = await call({ adminId: OTHER }, { id: CASE_ID, ownerAdminId: OWNER, status: "decided" });

    expect(r.status).toHaveBeenCalledWith(409);
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.case_events.create).not.toHaveBeenCalled();
  });

  it("loses the claim when another admin reassigned the case first", async () => {
    // The other request committed between this one's read and its write. The claim
    // matches no row, so this one answers 409 and writes no event: two events both
    // saying "from A" would be a handover that never happened.
    prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });

    const r = await call({ adminId: OTHER });

    expect(r.status).toHaveBeenCalledWith(409);
    expect(prisma.__tx.case_events.create).not.toHaveBeenCalled();
  });

  it("accepts a 24-character hex id in either case", async () => {
    // The pattern is case-insensitive on purpose: an ObjectId pasted from anywhere
    // that upper-cases it is still the same account. Dropping the flag turns this
    // into a 400, which is why the case is asserted here rather than left to the
    // lower-case ids the other tests happen to use.
    const upper = "A".repeat(24);
    const r = await call({ adminId: upper });

    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ reassigned: true, ownerAdminId: upper });
  });
});

// An admin who cannot sign in cannot follow a case, and nothing would surface it:
// the case would sit with an owner who never sees it. The filter is the fix, so
// the query itself is what these assert.
describe("the pool is only admins who can still sign in", () => {
  it("asks the pool for live admins, not every admin row", async () => {
    const db = adminDb([{ id: "a" }]);
    await pickCaseOwner(db, () => 0);
    // The role is the only filter: the flags are read and judged in code, because
    // this client cannot express "absent or false" on a required Boolean and a
    // clause here would drop every admin row written before the column existed.
    expect(db.users.findMany.mock.calls[0][0].where).toEqual({ role: "admin" });
    // The pool is read in id order, so the pick is a function of the admins that
    // exist rather than of whatever order the database returns them in: without
    // it the same random draw can land on a different admin between two runs and
    // nothing here would notice.
    expect(db.users.findMany.mock.calls[0][0].orderBy).toEqual({ id: "asc" });
  });

  it("keeps an admin whose flags are absent, because absent means the default", async () => {
    // A row written before isDeleted and isBlocked existed carries neither, and
    // this client has no filter that matches an absent required field. Judged in
    // code, absent is live - otherwise the pool is empty and every case opens
    // unowned with only a warning.
    const db = adminDb([{ id: "a" }, { id: "b", isDeleted: undefined, isBlocked: undefined }]);
    expect(await pickCaseOwner(db, () => 0.9)).toBe("b");

    prisma.__tx.users.findFirst.mockResolvedValue({ id: "e".repeat(24) });
    const r = res();
    await reassignCase(
      { params: { id: "a".repeat(24) }, body: { adminId: "e".repeat(24) }, user: { id: "f".repeat(24) } } as any,
      r,
      jest.fn(),
    );
    expect(r.status).toHaveBeenCalledWith(200);
  });

  it("drops an admin who is deleted or blocked, whichever flag says so", async () => {
    const db = adminDb([{ id: "gone", isDeleted: true }, { id: "blocked", isBlocked: true }, { id: "live" }]);
    expect(await pickCaseOwner(db, () => 0)).toBe("live");

    prisma.__tx.users.findFirst.mockResolvedValue({ id: "e".repeat(24), isBlocked: true });
    const r = res();
    await reassignCase(
      { params: { id: "a".repeat(24) }, body: { adminId: "e".repeat(24) }, user: { id: "f".repeat(24) } } as any,
      r,
      jest.fn(),
    );
    expect(r.status).toHaveBeenCalledWith(409);
  });

  it("refuses to hand a case to an admin who cannot sign in", async () => {
    prisma.__tx.order_cases.findUnique.mockResolvedValue({
      id: "a".repeat(24),
      ownerAdminId: null,
      status: "open",
    });
    const r = res();
    const next = jest.fn();
    await reassignCase(
      {
        params: { id: "a".repeat(24) },
        body: { adminId: "e".repeat(24) },
        user: { id: "f".repeat(24) },
      } as any,
      r,
      next,
    );
    // The target lookup has to carry the same filter as the pool. Dropping either
    // flag from the query leaves an admin who cannot sign in eligible, and nothing
    // would surface it: the case would sit with an owner who never sees it.
    expect(prisma.__tx.users.findFirst.mock.calls[0][0].where).toEqual({
      id: "e".repeat(24),
      role: "admin",
    });
    expect(next).not.toHaveBeenCalled();
  });
});

// A short hex id is the failure this validation exists to prevent: it passes a
// loose pattern, Prisma throws on the malformed ObjectId, and the catch turns a
// promised 400 into a 500.
describe("reassigning a case: a malformed id is a 400, not a 500", () => {
  it("answers 400 for a hex id that is too short to be an ObjectId", async () => {
    const r = res();
    const next = jest.fn();
    await reassignCase(
      {
        params: { id: "a".repeat(24) },
        body: { adminId: "abc123" },
        user: { id: "f".repeat(24) },
      } as any,
      r,
      next,
    );
    expect(r.status).toHaveBeenCalledWith(400);
    expect(prisma.users.findFirst).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});

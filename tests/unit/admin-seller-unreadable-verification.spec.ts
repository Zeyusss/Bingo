// The console side of an unreadable verificationStatus.
//
// The login refuses such a seller by name and tells them to contact support. Support can find the
// seller in the admin list - that select omits the column - but the detail panel is the read that
// selects it, so it threw the same exception the login did: the one screen that could have repaired
// the row was the one screen that could not open it. Measured against the real client at 35db7a79d:
// the detail select throws PrismaClientUnknownRequestError, the same select minus the column reads,
// aggregateRaw returns the stored string, and a typed update writes a legal value.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/admin-service/src/controllers/admin/seller-retirement", () => ({
  retireSeller: jest.fn(async () => ({})),
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(async () => ({})),
}));
jest.mock("@packages/libs/imagekit", () => ({
  __esModule: true,
  imagekit: { url: jest.fn(), upload: jest.fn(), deleteFile: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn(), updateMany: jest.fn(), aggregateRaw: jest.fn() },
    productAnalytics: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import { retireSeller } from "../../apps/admin-service/src/controllers/admin/seller-retirement";
import {
  getSellerDetails,
  isUnreadableVerificationStatus,
  repairVerificationStatus,
} from "../../apps/admin-service/src/controllers/admin/sellers";

const db = prisma as any;
const audit = auditAdminAction as jest.Mock;
const sellerId = "64b7f0f0f0f0f0f0f0f0f0f0";

// The client's own words, captured from @prisma/client 6.10.1: the enum name is quoted.
const enumError = () =>
  Object.assign(
    new Error("\nInvalid `prisma.sellers.findUnique()` invocation:\n\n\nValue 'Verified' not found in enum 'VerificationStatus'"),
    { name: "PrismaClientUnknownRequestError" },
  );

const readableSeller = () => ({
  id: sellerId,
  name: "S",
  email: "s@example.com",
  phone_number: "+201000000000",
  country: "EG",
  isBlocked: false,
  isDeleted: false,
  createdAt: new Date(),
  shop: { id: "shop1", products: [], followers: [], orders: [] },
});

const answer = () => {
  const res: any = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
};

beforeEach(() => {
  // Reset, not clear. `mockClear` empties the call log and leaves the once-queue alone, so a case
  // that queued a rejection the code never consumed handed it to the next case's first read - a
  // failure that would surface in a test that has nothing to do with the one that queued it.
  //
  // `resetAllMocks` strips EVERY mock, including the ones the `jest.mock` factories above return:
  // the reset does not know which implementations came from a factory and which a case set. Three
  // factories in this file promise a value - `retireSeller` and `auditAdminAction` each resolve
  // `{}`, and the logger's four methods are jest.fn - so all three are re-established here, beside
  // the prisma baseline. Without that, a case that drives the delete or the audit path reads
  // `undefined` where the factory promised `{}` (the controller reads `retireSeller`'s return), and
  // nothing in the file would say why: exactly the defect this cut is about, one layer down.
  //
  // Jest's public API cannot ask a mock what is still queued - `mock.results` records calls that
  // happened, not implementations waiting - which is why each case below also states how many reads
  // it expects: a queue nobody consumed shows up as a count, and it fails in its own case.
  jest.resetAllMocks();
  db.productAnalytics.findMany.mockResolvedValue([]);
  (retireSeller as jest.Mock).mockImplementation(async () => ({}));
  (auditAdminAction as jest.Mock).mockImplementation(async () => ({}));
});

// What the reset takes with it, and what the `beforeEach` puts back.
//
// `resetAllMocks` strips the implementations the `jest.mock` factories returned as well as the ones a
// case set, so a `beforeEach` that resets and restores only the prisma baseline leaves the other
// mocks answering `undefined` where their factory promised a value. That is invisible until a case
// drives one of those paths, and then it reads as a controller bug rather than as a mock that was
// never restored - the defect class this cut is about. Pinned here so the next person who adds a
// factory to this file has to say what restores it.
describe("the mocks the reset strips", () => {
  it("still resolve the values their factories promised", async () => {
    await expect((retireSeller as jest.Mock)({})).resolves.toEqual({});
    await expect((auditAdminAction as jest.Mock)({})).resolves.toEqual({});
  });
});

describe("the seller detail panel and a verificationStatus this build cannot read", () => {
  it("opens the row anyway, and names the stored value", async () => {
    db.sellers.findUnique.mockRejectedValueOnce(enumError()).mockResolvedValueOnce(readableSeller());
    db.sellers.aggregateRaw.mockResolvedValue([{ _id: { $oid: sellerId }, verificationStatus: "Verified" }]);
    const res = answer();

    await getSellerDetails({ params: { sellerId } } as any, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    // The row is readable in every other respect, so the panel is not blank.
    expect(body.seller.name).toBe("S");
    // And the stored value is named: an admin picking a replacement has to see what is there.
    expect(body.verificationStatusUnreadable).toMatchObject({ storedValue: "Verified", absent: false });
    // Null rather than absent on the row: the column was not read, and "never set" is a different fact.
    expect(body.seller.verificationStatus).toBeNull();
    // Two reads were queued - the rejection, then the readable row - and both were taken.
    expect(db.sellers.findUnique).toHaveBeenCalledTimes(2);
  });

  it("does not open the repair panel for an enum name that only starts with the one in use", async () => {
    // The row this cut is about: unanchored, this error took the fallback and the panel offered a
    // repair for a seller whose row reads fine.
    const nearMiss = clientError("Value 'Verified' not found in enum 'VerificationStatusV2'");
    db.sellers.findUnique.mockRejectedValueOnce(nearMiss);
    const res = answer();
    const next = jest.fn();

    await getSellerDetails({ params: { sellerId } } as any, res, next);

    expect(next).toHaveBeenCalledWith(nearMiss);
    expect(db.sellers.aggregateRaw).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(db.sellers.findUnique).toHaveBeenCalledTimes(1);
  });

  it("opens the row when the column holds a value of the wrong type, not just an unknown enum member", async () => {
    // Measured on the running stack: a planted object in `verificationStatus` does not arrive as the
    // enum error at all. The client cannot convert it, so it throws a KNOWN request error, code
    // P2023, whose sentence is "Inconsistent column data: Failed to convert ... for the field
    // verificationStatus". The guard recognised only the enum spelling, so the fallback never fired,
    // the details read answered 409 RECORD_UNREADABLE, and the drawer showed "No details available."
    // with no Repair control - the panel that repairs a row could not open the row.
    const typeError = Object.assign(
      new Error(
        "\nInvalid `prisma.sellers.findUnique()` invocation:\n\nInconsistent column data: Failed to convert FieldValue to Enum(FileId(0), EnumId(10)) for the field verificationStatus.",
      ),
      { name: "PrismaClientKnownRequestError", code: "P2023" },
    );
    db.sellers.findUnique.mockRejectedValueOnce(typeError).mockResolvedValueOnce(readableSeller());
    db.sellers.aggregateRaw.mockResolvedValue([
      { _id: { $oid: sellerId }, verificationStatus: { some: "object" } },
    ]);
    const res = answer();

    await getSellerDetails({ params: { sellerId } } as any, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.seller.name).toBe("S");
    // The stored value is carried through as it is, object and all: the admin is choosing a
    // replacement for exactly that, and a flattened rendering would be a different fact.
    expect(body.verificationStatusUnreadable).toMatchObject({ absent: false });
    expect(body.verificationStatusUnreadable.storedValue).toEqual({ some: "object" });
    expect(body.seller.verificationStatus).toBeNull();
    // The rejection and the fallback read, both taken: a queue left with an entry would show here.
    expect(db.sellers.findUnique).toHaveBeenCalledTimes(2);
  });

  it("does not take the type-mismatch arm for another column's conversion failure", async () => {
    // Bounded to this field, like the enum test: a row whose OTHER column cannot be converted is not
    // this panel's repair, and offering one would send an admin to fix the wrong thing.
    const otherColumn = Object.assign(
      new Error("Inconsistent column data: Failed to convert FieldValue to Enum(FileId(0)) for the field payoutMethod."),
      { name: "PrismaClientKnownRequestError", code: "P2023" },
    );
    db.sellers.findUnique.mockRejectedValueOnce(otherColumn);
    const res = answer();
    const next = jest.fn();

    await getSellerDetails({ params: { sellerId } } as any, res, next);

    expect(next).toHaveBeenCalledWith(otherColumn);
    expect(res.status).not.toHaveBeenCalled();
    expect(db.sellers.findUnique).toHaveBeenCalledTimes(1);
  });

  it("does not relabel any other failure as unreadable", async () => {
    // A broad catch here would hide a database that is down, a wrong query or a missing
    // permission behind a label that tells an admin to repair a row that is fine.
    const failure = new Error("connect ECONNREFUSED 127.0.0.1:27017");
    db.sellers.findUnique.mockRejectedValueOnce(failure);
    const res = answer();
    const next = jest.fn();

    await getSellerDetails({ params: { sellerId } } as any, res, next);

    expect(next).toHaveBeenCalledWith(failure);
    expect(res.status).not.toHaveBeenCalled();
    expect(db.sellers.aggregateRaw).not.toHaveBeenCalled();
    expect(db.sellers.findUnique).toHaveBeenCalledTimes(1);
  });
});

// The recogniser decides whether a person is offered a repair for a row that may read fine. It is
// narrow on purpose, and these are the messages that look like the one it wants without being it.
const clientError = (message: string) =>
  Object.assign(new Error(message), { name: "PrismaClientUnknownRequestError" });

// The recogniser, asked directly rather than through a route.
//
// The type-mismatch arm had exactly one case and it reached it through the details handler, so the
// arm was pinned only as a side effect of the handler being wired the way it is: delete the arm and
// the handler case reds, but nothing says the arm itself was ever asked. This is that case, and it
// is what makes the enum-only mutation red two cases instead of one - one through the handler, one
// on the function.
describe("the recogniser, asked directly", () => {
  const p2023 = (field: string) =>
    Object.assign(
      new Error(
        `\nInvalid \`prisma.sellers.findUnique()\` invocation:\n\nInconsistent column data: Failed to convert FieldValue to Enum(FileId(0), EnumId(10)) for the field ${field}.`,
      ),
      { name: "PrismaClientKnownRequestError", code: "P2023" },
    );

  it("accepts a conversion failure that names this field", () => {
    expect(isUnreadableVerificationStatus(p2023("verificationStatus"))).toBe(true);
  });

  it("refuses the same failure when it names another field", () => {
    // The bound is the field name, not the code: another column's conversion failure is a real
    // fault and belongs in the error handler, not in this panel's repair.
    expect(isUnreadableVerificationStatus(p2023("payoutMethod"))).toBe(false);
  });
});

describe("the recogniser, on messages that only look like the one it wants", () => {
  it.each([
    [
      "a bare phrase, with no Value lead-in, inside a Prisma error",
      "Value '' not found in enum 'VerificationStatus'",
      true,
    ],
    [
      "the captured message, quoted",
      "\nInvalid `prisma.sellers.findUnique()` invocation:\n\n\nValue 'Verified' not found in enum 'VerificationStatus'",
      true,
    ],
    ["a client that drops the quotes round the enum name", "Value Escalated not found in enum VerificationStatus", true],
    [
      "a client that appends the expected values",
      "Value 'Verified' not found in enum 'VerificationStatus'. Expected one of None, Pending",
      true,
    ],
    ["an enum name that only starts with the one in use", "Value 'Verified' not found in enum 'VerificationStatusV2'", false],
    [
      "an unquoted enum name that only starts with the one in use",
      "Value Verified not found in enum VerificationStatusV2",
      false,
    ],
  ])("%s", (_label, message, expected) => {
    expect(isUnreadableVerificationStatus(clientError(message))).toBe(expected);
  });

  it("does not read prose that quotes the phrase as unreadable, because it is not a Prisma error", () => {
    // The discriminator is the error's identity, not the sentence's shape: once the gate above knows
    // the error is Prisma's, the phrase is accepted with or without a `Value ...` lead-in. Prose
    // cannot arrive inside a Prisma validation error, so it fails on the identity instead - which is
    // why this case is a plain Error and not a PrismaClientUnknownRequestError carrying prose.
    const prose = new Error(
      "The rollback note says some rows read 'not found in enum VerificationStatus' after the rename",
    );
    expect(isUnreadableVerificationStatus(prose)).toBe(false);
  });

  it("still recognises a message whose value is empty, because the failure is the same one", () => {
    // The value is what an operator needs, but its absence is not a reason to stop recognising the
    // failure: the login logs "(value not named in the error)" for exactly this message rather than
    // answering the 500 it was built to replace.
    expect(isUnreadableVerificationStatus(clientError("Value '' not found in enum 'VerificationStatus'"))).toBe(true);
  });
});

describe("repairing the value", () => {
  const repair = async (body: any) => {
    const res = answer();
    const next = jest.fn();
    await repairVerificationStatus({ params: { sellerId }, body, user: { id: "admin-1" } } as any, res, next);
    return { res, next };
  };

  it("writes one value, verifies the row now reads, and records both values", async () => {
    db.sellers.findUnique
      .mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") })
      .mockResolvedValueOnce({ id: sellerId, verificationStatus: "Pending" });
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: "Verified" }]);
    db.sellers.updateMany.mockResolvedValue({ count: 1 });

    const { res, next } = await repair({ verificationStatus: "Pending" });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    // The write is pinned to the version the repair read, so a second admin cannot land on top.
    expect(db.sellers.updateMany).toHaveBeenCalledWith({
      // The version pin, and the approve path's own `isBlocked: false`: a blocked seller's
      // verification is not something this console moves.
      where: {
        id: sellerId,
        updatedAt: new Date("2026-12-16T09:00:00Z"),
        // From the shared module rather than spelled here: `isBlocked: false` plus the
        // not-deleted arm is one definition, and a hand-written copy in a controller is the
        // class seller-not-deleted-absent.spec.ts exists to catch.
        isBlocked: false,
        isDeleted: { not: true },
      },
      data: { verificationStatus: "Pending" },
    });
    // The record: who, what it was, what it became.
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: "admin-1" } }),
      "verification.repair_unreadable",
      expect.objectContaining({ id: sellerId }),
      expect.objectContaining({ statusFrom: "Verified", statusTo: "Pending" }),
    );
  });

  it("refuses a row whose status reads, because that is a review and not a repair", async () => {
    // The precondition that makes the endpoint do what its name says. Without it, POSTing
    // Approved onto a row that reads Pending answers 200 and writes an audit row labelled
    // "repair_unreadable" whose own statusFrom says Pending - and it would reach `Approved`
    // without a reviewer, which is the value `accountCheckRefusal` reads as "a person reviewed
    // the identity" when it decides whether a payout destination may be recorded as verified.
    db.sellers.findUnique.mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") });
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: "Pending" }]);

    const { res, next } = await repair({ verificationStatus: "Approved" });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0].message)).toMatch(/review decision rather than a repair/);
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("refuses a stored value that is not a string, and names the type it read", async () => {
    // `!storedValue` is true for a non-string, and the sentence used to say the value reads - the
    // opposite of the fact, on the one screen where the admin cannot check it. The message now
    // names what it saw, so a reader is told there is a number in an enum column rather than told
    // the row is fine.
    db.sellers.findUnique.mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") });
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: 5 }]);

    const { res, next } = await repair({ verificationStatus: "Pending" });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    const said = String(res.json.mock.calls[0][0].message);
    expect(said).toContain("number 5");
    expect(said).not.toContain("a value this build reads");
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("refuses the empty string, and does not call it a value this build reads", async () => {
    // The shape the row was widened for: "" is a string, so it takes the `storedValue` arm as a
    // string and is still not a member of the enum. One sentence covers it and the non-string
    // above, which is why neither of them needed a fourth branch.
    db.sellers.findUnique.mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") });
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: "" }]);

    const { res } = await repair({ verificationStatus: "Pending" });

    expect(res.status).toHaveBeenCalledWith(409);
    const said = String(res.json.mock.calls[0][0].message);
    expect(said).toContain('string ""');
    expect(said).not.toContain("a value this build reads");
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
  });

  it("names a column that was never written as absent, not as a value it read", async () => {
    // The fourth shape, and the only one whose sentence is written specially: `absent` is the
    // column missing from the document, which reads as the enum's default rather than as a value
    // nothing here can classify. Without this case the sentence could lose that branch and every
    // case above would stay green, because the number and the empty string both take the other arm.
    db.sellers.findUnique.mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") });
    // The projection returns the document without the field, which is what `storedVerificationStatus`
    // reads as `{ value: null, absent: true }`.
    db.sellers.aggregateRaw.mockResolvedValue([{ _id: { $oid: sellerId } }]);

    const { res } = await repair({ verificationStatus: "Pending" });

    expect(res.status).toHaveBeenCalledWith(409);
    const said = String(res.json.mock.calls[0][0].message);
    expect(said).toContain("absent, which reads as its default");
    // The flattening this pins against: without the branch the sentence prints `object null`, which
    // says the column was written with a null rather than never written at all.
    expect(said).not.toContain("object null");
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("cuts a long stored value with a marker, and never past the length it says", async () => {
    // The shape that reaches this sentence is a value of another type, and an object in an enum
    // column can be kilobytes long. Cut at a fixed count with no marker, the fragment reads as the
    // whole value: the admin sees a broken fragment and has nothing saying it was shortened. The
    // assertion is on the rendered sentence, not on a length - a fragment with a marker and one
    // without are the same length apart from the marker.
    const storedValue = { note: "x".repeat(200) };
    db.sellers.findUnique.mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") });
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: storedValue }]);

    const { res } = await repair({ verificationStatus: "Pending" });

    expect(res.status).toHaveBeenCalledWith(409);
    const said = String(res.json.mock.calls[0][0].message);
    // 60 characters in total: 57 of the JSON, then the marker.
    const shown = `${JSON.stringify(storedValue).slice(0, 57)}...`;
    expect(shown).toHaveLength(60);
    expect(said).toContain(`object ${shown}`);
    // Nothing of the value past the budget, and no fragment that ends as though it were whole.
    expect(said).not.toContain("x".repeat(58));
    expect(said).not.toContain(JSON.stringify(storedValue).slice(0, 58));
    expect(said).toContain("and this repair only replaces a status this build cannot read");
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
  });

  it("shows a value that fits whole, with no marker", async () => {
    // The other direction: a marker on everything would tell an admin that a value this build shows
    // in full had been cut.
    db.sellers.findUnique.mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") });
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: { kind: "weird" } }]);

    const { res } = await repair({ verificationStatus: "Pending" });

    expect(res.status).toHaveBeenCalledWith(409);
    const said = String(res.json.mock.calls[0][0].message);
    expect(said).toContain('object {"kind":"weird"}');
    expect(said).not.toContain("...");
  });

  it("refuses when the stored value cannot be read, rather than writing blind", async () => {
    db.sellers.findUnique.mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") });
    db.sellers.aggregateRaw.mockRejectedValue(new Error("connection reset"));

    const { res } = await repair({ verificationStatus: "Pending" });

    expect(res.status).toHaveBeenCalledWith(409);
    // The 409 that carried the instruction. It used to end "Reload the seller and check the row
    // before trying again", and the panel now re-reads the seller itself on that branch, so the
    // sentence was asking a person to do what the code can do. This is the arm the sentence was
    // on - the ban covers MONEY_REFUSALS and EDGE_REFUSALS, and this admin sentence is in
    // neither - so the absence of the instruction is pinned here, on the message this case
    // actually receives. Putting it back reds this case and nothing else.
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).toMatch(/could not be read/);
    expect(message).not.toMatch(/reload/i);
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("refuses a value this build does not know", async () => {
    const { next, res } = await repair({ verificationStatus: "Verified" });

    expect(next).toHaveBeenCalled();
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(200);
  });

  it("tells the admin the row moved rather than overwriting a repair", async () => {
    db.sellers.findUnique
      .mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") })
      // The flags read after the zero count: the row is live, so the version is what moved.
      .mockResolvedValueOnce({ isBlocked: false, isDeleted: false });
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: "Verified" }]);
    db.sellers.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await repair({ verificationStatus: "Pending" });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0].message)).toMatch(/changed while it was being repaired/);
    expect(audit).not.toHaveBeenCalled();
  });

  it("tells a blocked seller's admin the block, not that the row moved", async () => {
    // Nothing changed: the row is blocked, and the where pins isBlocked false. The old sentence
    // sent the admin to reload and retry, which reproduces the same refusal for the same reason.
    db.sellers.findUnique
      .mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") })
      .mockResolvedValueOnce({ isBlocked: true, isDeleted: false });
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: "Verified" }]);
    db.sellers.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await repair({ verificationStatus: "Pending" });

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).toMatch(/blocked/);
    expect(message).not.toMatch(/changed while it was being repaired/);
    expect(audit).not.toHaveBeenCalled();
  });

  it("tells a deleted seller's admin the row is deleted, not that it moved", async () => {
    db.sellers.findUnique
      .mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") })
      .mockResolvedValueOnce({ isBlocked: false, isDeleted: true });
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: "Verified" }]);
    db.sellers.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await repair({ verificationStatus: "Pending" });

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).toMatch(/deleted/);
    expect(message).not.toMatch(/changed while it was being repaired/);
  });

  it("does not claim a repair the row cannot prove", async () => {
    // The write landed and the row still does not read. Saying "repaired" would be a claim about
    // a state nobody checked, which is the failure the whole row is about.
    db.sellers.findUnique
      .mockResolvedValueOnce({ id: sellerId, updatedAt: new Date("2026-12-16T09:00:00Z") })
      .mockRejectedValueOnce(enumError());
    db.sellers.aggregateRaw.mockResolvedValue([{ verificationStatus: "Verified" }]);
    db.sellers.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await repair({ verificationStatus: "Pending" });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0].message)).toMatch(/still cannot be read/);
    // Both reads queued - the row, then the re-read that still fails - were taken.
    expect(db.sellers.findUnique).toHaveBeenCalledTimes(2);
    expect(audit).not.toHaveBeenCalled();
  });
});

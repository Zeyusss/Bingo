// Which arm answered, for every fact in the family: the client's code, or the message it sent
// instead. Rows 2486 to 2492 are the seven predicates this replaces; row 2495 is the reason the
// arm is exposed at all - before this, a caller could not tell a client's answer from a guess
// about prose, and a driver upgrade that reworded a message would move a money path silently.
import {
  errorArm,
  writeConflictArm,
  uncommittedAbortArm,
  duplicateKeyArm,
  redemptionDuplicateArm,
  missingRowArm,
  conversionFailureArm,
  isWriteConflict,
  isDuplicateKey,
  isRedemptionDuplicate,
  isMissingRow,
  isConversionFailure,
} from "@packages/utils/error-classification";

type Fact = {
  name: string;
  arm: (error: any) => string;
  boolean: (error: any) => boolean;
  code: any;
  message: string;
  // A code the fact does not own, so "code present" cannot be what makes it true.
  otherCode: any;
};

const facts: Fact[] = [
  {
    name: "write conflict",
    arm: writeConflictArm,
    boolean: isWriteConflict,
    code: { code: "P2034" },
    message: "Transaction failed due to a write conflict or a deadlock",
    otherCode: { code: "P2002" },
  },
  {
    name: "uncommitted abort",
    arm: uncommittedAbortArm,
    boolean: isUncommittedAbortish,
    code: { code: "P2028" },
    message: "Transaction API error: Transaction already closed: has been aborted",
    otherCode: { code: "P2034" },
  },
  {
    name: "duplicate key",
    arm: duplicateKeyArm,
    boolean: isDuplicateKey,
    code: { code: "P2002" },
    message: 'E11000 duplicate key error collection: bingo.ledger_entries index: key_1',
    otherCode: { code: "P2025" },
  },
  {
    name: "redemption duplicate",
    arm: redemptionDuplicateArm,
    boolean: isRedemptionDuplicate,
    code: { code: "P2002", meta: { modelName: "coupon_redemptions" } },
    message: 'E11000 duplicate key error collection: bingo.coupon_redemptions index: dedupeKey_1',
    otherCode: { code: "P2002", meta: { modelName: "orders" } },
  },
  {
    name: "missing row",
    arm: missingRowArm,
    boolean: isMissingRow,
    code: { code: "P2025" },
    message: "An operation failed because it depends on one or more records that were required but not found. No record was found for an update.",
    otherCode: { code: "P2002" },
  },
  {
    name: "conversion failure",
    arm: conversionFailureArm,
    boolean: isConversionFailure,
    code: { code: "P2032" },
    message: 'Error converting field "helpRequestId" of expected non-nullable type "String"',
    otherCode: { code: "P2025" },
  },
];

function isUncommittedAbortish(error: any): boolean {
  // The boolean companion, kept beside the arm for the same reason the others are.
  return uncommittedAbortArm(error) !== "none";
}

describe("each fact answers from the code when a code arrives", () => {
  it.each(facts.map((f) => [f.name, f] as const))(
    "%s: the code answers, with a message that says nothing",
    (_name, fact) => {
      // The message is deliberately empty of the phrase the fallback looks for: if the arm is
      // "code" and the boolean is true, only the code can have decided it.
      expect(fact.arm({ ...fact.code, message: "nothing to see here" })).toBe("code");
      expect(fact.boolean({ ...fact.code, message: "nothing to see here" })).toBe(true);
    },
  );
});

describe("each fact falls back to the message only when no code arrives", () => {
  it.each(facts.map((f) => [f.name, f] as const))(
    "%s: the message answers, and says that it did",
    (_name, fact) => {
      expect(fact.arm({ message: fact.message })).toBe("message");
      expect(fact.boolean({ message: fact.message })).toBe(true);
    },
  );
});

describe("a code the fact does not own does not make it true", () => {
  it.each(facts.map((f) => [f.name, f] as const))(
    "%s: another code and an unrelated message answer none",
    (_name, fact) => {
      expect(fact.arm({ ...fact.otherCode, message: "connection reset by peer" })).toBe("none");
      expect(fact.boolean({ ...fact.otherCode, message: "connection reset by peer" })).toBe(false);
    },
  );
});

describe("the code wins when both arms would answer", () => {
  it.each(facts.map((f) => [f.name, f] as const))(
    "%s: both present answers code",
    (_name, fact) => {
      expect(fact.arm({ ...fact.code, message: fact.message })).toBe("code");
    },
  );
});

describe("the arms row 2492 named", () => {
  it("a bare driver code decides a duplicate key with no message at all", () => {
    // The coupon-redemption index's own test was a message regex and nothing else, so this shape
    // - the driver's number, no words - was unclassified there. It is the same fact.
    expect(isDuplicateKey({ code: 11000 })).toBe(true);
    expect(duplicateKeyArm({ code: 11000 })).toBe("code");
    expect(isDuplicateKey({ code: "E11000" })).toBe(true);
  });

  it("a nested code answers for a write conflict, which is where meta.code comes from", () => {
    expect(isWriteConflict({ meta: { code: "P2034" } })).toBe(true);
    expect(writeConflictArm({ meta: { code: "P2034" } })).toBe("code");
  });

  it("a reservation race is a write conflict by its class, not by its words", () => {
    const error = Object.assign(new Error("stock moved"), { name: "ReservationRaceError" });
    expect(writeConflictArm(error)).toBe("code");
  });

  it("an error that is neither fact is none, which is not the same as false", () => {
    expect(errorArm(new Error("boom"), { byCode: () => false, byMessage: () => false })).toBe("none");
  });
});

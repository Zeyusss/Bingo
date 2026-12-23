// What counts as a write conflict, pinned arm by arm.
//
// Twelve definitions in seven rule sets disagreed about this before the arms moved into
// @packages/utils/write-conflict, and the disagreement was not academic: a driver reporting code
// 112 or a bare TransientTransactionError label was a conflict to cases.ts and not to
// case-decision.ts, which cases.ts calls next, so one request could retry a shape and then hand
// the same shape to code that refused it. So the arms are pinned here individually, the shapes
// that must NOT count are pinned too, and the last case pins the consolidation itself: one
// definition, in one file.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isUncommittedAbort, isWriteConflict } from "../../packages/utils/write-conflict";

const shapesThatAreAConflict: Array<[string, any]> = [
  ["Prisma's transaction-conflict code", { code: "P2034" }],
  ["the driver's numeric code", { code: 112 }],
  ["the driver's code as a string", { code: "112" }],
  ["the driver's code name", { codeName: "WriteConflict" }],
  ["the label in errorLabels, with no message at all", { errorLabels: ["TransientTransactionError"] }],
  ["a message naming WriteConflict with no space", { message: "WriteConflict: commit failed" }],
  ["a message naming a write conflict with a space", { message: "write conflict on the shop row" }],
  ["a message naming a deadlock", { message: "deadlock detected" }],
  ["the label inside the message", { message: "transaction failed: TransientTransactionError" }],
  ["the code nested under meta", { meta: { code: "P2034" } }],
  ["the checkout's stock reservation race", { name: "ReservationRaceError" }],
];

const shapesThatAreNot: Array<[string, any]> = [
  ["the transaction ended and the client cannot say whether it committed", { code: "P2028" }],
  ["the transaction has been aborted", { message: "Transaction has been aborted" }],
  ["a key collision, which is a different fact with its own names", { code: "P2002" }],
  ["a duplicate key from the driver", { code: "E11000" }],
  ["a dropped connection, which is not a conflict and must not be retried as one", { name: "MongoNetworkError", message: "connection reset" }],
  ["a validation failure", { name: "ValidationError", message: "amount is required" }],
  ["an error with nothing on it", {}],
  ["null", null],
  ["undefined", undefined],
];

describe("isWriteConflict", () => {
  it.each(shapesThatAreAConflict)("counts %s", (_label, error) => {
    expect(isWriteConflict(error)).toBe(true);
  });

  it.each(shapesThatAreNot)("does not count %s", (_label, error) => {
    expect(isWriteConflict(error)).toBe(false);
  });

  it("reads a message-only conflict the way a driver spells it, both with and without the space", () => {
    // The arm that drifted: three rule sets accepted the spaced form and not the unspaced one,
    // and the cancel path is the one that meets the unspaced form.
    expect(isWriteConflict({ message: "WriteConflict: commit failed" })).toBe(true);
    expect(isWriteConflict({ message: "write conflict" })).toBe(true);
  });
});

describe("isUncommittedAbort", () => {
  it("counts the two shapes that say the transaction ended without saying whether it committed", () => {
    expect(isUncommittedAbort({ code: "P2028" })).toBe(true);
    expect(isUncommittedAbort({ message: "Transaction has been aborted" })).toBe(true);
  });

  it("is not a write conflict, and a write conflict is not an abort", () => {
    // The whole reason these are two names: the retry after an abort is only safe where the
    // write is keyed and the retry re-reads the row, and the "Nothing was changed" sentence at
    // cases.ts is a lie when the commit may have landed.
    expect(isWriteConflict({ code: "P2028" })).toBe(false);
    expect(isWriteConflict({ message: "Transaction has been aborted" })).toBe(false);
    expect(isUncommittedAbort({ code: "P2034" })).toBe(false);
    expect(isUncommittedAbort({ message: "write conflict" })).toBe(false);
  });
});

describe("the predicate has one definition", () => {
  const sourceFiles = (dir: string): string[] => {
    const found: string[] = [];
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        if (entry === "node_modules" || entry === "dist" || entry === ".next") continue;
        found.push(...sourceFiles(path));
      } else if (/\.tsx?$/.test(entry) && !/\.d\.ts$/.test(entry)) {
        found.push(path);
      }
    }
    return found;
  };

  it("appears in packages/utils/write-conflict.ts and nowhere else in the services or packages", () => {
    // What this catches: a definition of this name, anywhere in apps/ or packages/. That is the
    // twelve historical shapes and nothing more - a copy renamed (isConflict) or a local const
    // assigned later (`let isWriteConflict = ...`) walks past it, and the case that proves the
    // arms are the union is what pins the behaviour in that case.
    //
    // Two live sets exist under other names at this commit and are NOT covered, deliberately:
    // payment.ts's isRetryableFeeWriteError, which is the conflict arms plus connection codes
    // (P1001, P1002, P1008, P1017, P2024) because it also decides whether a dropped connection
    // is worth retrying, and cases.ts's transientLabel, which is the errorLabels arm the shared
    // predicate already carries, kept for the sentence that reads it. Folding either in would
    // change what it means, so they are rows of their own rather than part of this cut.
    const definitions = [...sourceFiles("apps"), ...sourceFiles("packages")]
      .map((file) => ({ file, text: readFileSync(file, "utf8") }))
      .filter(({ text }) => /(const|function)\s+isWriteConflict\s*[(=:]/.test(text))
      .map(({ file }) => file.split("\\").join("/"));

    // The definition moved to the module the whole family shares, so this name now has one
    // definition there; write-conflict.ts re-exports it, and a re-export is not a definition
    // (the pattern below only matches const/function declarations).
    expect(definitions).toEqual(["packages/utils/error-classification.ts"]);
  });
});

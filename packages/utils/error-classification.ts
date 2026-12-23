// Which arm decided an error's fact: the code the client sent, or the message it sent instead.
//
// Every predicate in this family answers one question - "is this a lost race", "is this a row
// that is already there", "is this a counter row that was never seeded" - and every one of them
// was written the same way: a list of client codes, then a regular expression over the message
// for the case where no code arrives. The order is right, and it stays: a code is the client's
// own answer, and a message is what is left when the client does not give one.
//
// What was missing is which arm answered. `isWriteConflict(error)` answering true says nothing
// about whether the driver reported P2034 or whether a sentence happened to contain the word
// "deadlock", and on a money path that difference is the whole question: the code arm is a
// fact about the client, the message arm is a guess about prose that a driver upgrade can
// reword. Row 2495 is exactly that: nine places classify an error by prose and none of them
// says so, so nothing can tell a reader that the fallback was the one that matched.
//
// So this module keeps the predicates and adds the arm beside each one. The boolean is
// `arm !== "none"`, which means every existing caller is unchanged; a caller that wants to
// know whether it is relying on the guess asks for the arm instead.
//
// Nothing here imports anything, deliberately: `write-conflict.ts` records that a file which
// must not pull in the Prisma client still takes these predicates, and that property is why the
// family lives in `packages/utils` at all.

/** Which arm answered. `code` is the client's own answer; `message` is the fallback. */
export type ErrorArm = "code" | "message" | "none";

const messageOf = (error: any): string => String(error?.message ?? error ?? "");

/** The code the client sent, in either of the two places the tree has seen it. */
export const errorCodeOf = (error: any): unknown => error?.code ?? error?.meta?.code;

export type ErrorRule = {
  /** The client's own facts: codes, code names, error labels, a named error class. */
  byCode?: (error: any) => boolean;
  /** The fallback: what the client said in words, when it gave no code. */
  byMessage?: (message: string) => boolean;
};

/**
 * The one place the two arms are ordered. Code first, because a code is an answer; message
 * second, because a message is what is left when there is no answer; and `none` when neither
 * arm recognises it, which is a different fact from "no" and must not be flattened into it.
 */
export const errorArm = (error: any, rule: ErrorRule): ErrorArm => {
  if (rule.byCode?.(error) === true) return "code";
  if (rule.byMessage?.(messageOf(error)) === true) return "message";
  return "none";
};

const codeIs = (error: any, ...codes: string[]): boolean => codes.includes(String(errorCodeOf(error)));

/**
 * Another writer got there first and this attempt wrote nothing.
 *
 * P2034 is Prisma's transaction-conflict code; 112 and codeName "WriteConflict" are the
 * driver's own spelling of the same thing; an `errorLabels` TransientTransactionError entry is
 * the same fact in the driver's third vocabulary; `meta.code` is a fallback for a client that
 * nests the code. ReservationRaceError is here because the checkout's stock reservation raises
 * it for this condition, and dropping that arm turns a retry into a 500.
 */
export const writeConflictArm = (error: any): ErrorArm =>
  errorArm(error, {
    byCode: (e) =>
      codeIs(e, "P2034", "112") ||
      String(e?.codeName) === "WriteConflict" ||
      String(e?.name) === "ReservationRaceError" ||
      (Array.isArray(e?.errorLabels) && e.errorLabels.includes("TransientTransactionError")),
    byMessage: (m) => /writeconflict|write conflict|transienttransactionerror|deadlock/i.test(m),
  });

/**
 * The transaction ended and the client cannot say whether it committed. NOT a write conflict:
 * a retry is only safe where the write is keyed and re-reads what it may have written.
 */
export const uncommittedAbortArm = (error: any): ErrorArm =>
  errorArm(error, {
    byCode: (e) => codeIs(e, "P2028"),
    byMessage: (m) => /has been aborted/i.test(m),
  });

/**
 * The row this write inserts is already there.
 *
 * `11000` is the driver's code and `E11000` its spelling inside a message, so both are code
 * arms here rather than one code and one pattern: a client that reports the number has answered.
 */
export const duplicateKeyArm = (error: any): ErrorArm =>
  errorArm(error, {
    byCode: (e) => codeIs(e, "P2002", "11000", "E11000"),
    byMessage: (m) => /unique constraint|duplicate key|E11000/i.test(m),
  });

/**
 * The coupon redemption that already landed is this one, so the retry is the completion rather
 * than a second use. Narrower than a duplicate key: it is a duplicate on one collection, which
 * is why the code arm names the model.
 */
export const redemptionDuplicateArm = (error: any): ErrorArm =>
  errorArm(error, {
    byCode: (e) => codeIs(e, "P2002") && e?.meta?.modelName === "coupon_redemptions",
    byMessage: (m) => /E11000/.test(m) && /dedupeKey/.test(m),
  });

/**
 * The counter row is missing: the deploy has not seeded it and the boot check did not run.
 * What follows this answer is a hard stop, so the message arm is the one to watch.
 */
export const missingRowArm = (error: any): ErrorArm =>
  errorArm(error, {
    byCode: (e) => codeIs(e, "P2025"),
    byMessage: (m) => /no record was found|record to update not found/i.test(m),
  });

/**
 * A stored value the schema cannot read. `P2032` is a column that failed to deserialize;
 * `P2023` is inconsistent column data generally, which is what the driver actually raises for a
 * stored date it cannot convert, and the parsers beside this predicate were written for it.
 */
export const conversionFailureArm = (error: any): ErrorArm =>
  errorArm(error, {
    byCode: (e) => codeIs(e, "P2032", "P2023"),
    byMessage: (m) => /Error converting field|Failed to convert/i.test(m),
  });

// The booleans every existing caller takes, unchanged in meaning and in name.
export const isWriteConflict = (error: any): boolean => writeConflictArm(error) !== "none";
export const isUncommittedAbort = (error: any): boolean => uncommittedAbortArm(error) !== "none";
export const isDuplicateKey = (error: any): boolean => duplicateKeyArm(error) !== "none";
export const isRedemptionDuplicate = (error: any): boolean => redemptionDuplicateArm(error) !== "none";
export const isMissingRow = (error: any): boolean => missingRowArm(error) !== "none";
export const isConversionFailure = (error: any): boolean => conversionFailureArm(error) !== "none";

// What counts as a write conflict, in one place.
//
// There were twelve definitions of this name across the order and product services, in seven
// rule sets, and they disagreed: a driver reporting code 112 or a bare TransientTransactionError
// label was a conflict to the copy cases.ts imports and not to the copy beside the refund record,
// so the same request could retry a conflict and then hand the same shape to code that refused
// it. Nothing at the call site showed which set it had reached.
//
// The arms do not differ by caller, they differ by fact, and there are two facts.
//
// Fact one - another writer got there first and this write wrote nothing. Every call site means
// this, and the arms below are the union of every set that was in the tree, because no caller
// ever needed to exclude one: P2034 (Prisma's transaction-conflict code), code 112 and codeName
// "WriteConflict" (the driver's own spelling of the same thing), an errorLabels
// TransientTransactionError entry, a message that names any of those or a deadlock, and
// `meta.code` as a fallback for a client that nests the code. ReservationRaceError is here
// because the checkout's stock reservation raises it for the same condition, and dropping that
// arm turns a retry into a 500 (create-payment-session.spec.ts pins it).
//
// Fact two - the transaction ended and the client cannot say whether it committed: P2028, or a
// message saying the transaction has been aborted. That is NOT a write conflict, and it must not
// be folded into one: the retry after it is only safe where the write is keyed and the retry
// re-reads the row, which is withdrawal-decide.ts:296 and nowhere else. Folding it in would put
// the abort behind the "Nothing was changed" sentence in cases.ts, which is a lie when the
// commit may have landed, and case-reopen-release.spec.ts pins that sentence against it.
// (Named by its symbol and not by a line: the sentence is CASE_MOVED_ON_REOPEN_MESSAGE, defined
// once in that file and used twice. The cite this replaces named cases.ts:1983, which at the
// revision it was written against was a comment line inside reopenCase's transaction-lost
// handling - the P2028 arm that must never speak that sentence - so it was wrong rather than
// stale, and no re-read of that line would ever have caught it.)
//
// A key collision is neither: it has its own names, isDuplicateKey and isRedemptionDuplicate,
// because "the row is already there" is not "another writer won the race".
//
// This module imports nothing, so a file that must not pull in the Prisma client - case-release.ts
// says so at its own definition - can still take the shared predicate.

const messageOf = (error: any): string => String(error?.message ?? error ?? "");

const codeOf = (error: any): unknown => error?.code ?? error?.meta?.code;

/**
 * Another writer got there first and this attempt wrote nothing. Safe to retry against a fresh
 * read: the work this attempt was going to do is still to do.
 */
export const isWriteConflict = (error: any): boolean =>
  String(codeOf(error)) === "P2034" ||
  String(codeOf(error)) === "112" ||
  String(error?.codeName) === "WriteConflict" ||
  String(error?.name) === "ReservationRaceError" ||
  (Array.isArray(error?.errorLabels) && error.errorLabels.includes("TransientTransactionError")) ||
  /writeconflict|write conflict|transienttransactionerror|deadlock/i.test(messageOf(error));

/**
 * The transaction ended and the client cannot say whether it committed. NOT a write conflict:
 * a retry is only safe where the write is keyed and re-reads what it may have written.
 */
export const isUncommittedAbort = (error: any): boolean =>
  String(codeOf(error)) === "P2028" || /has been aborted/i.test(messageOf(error));

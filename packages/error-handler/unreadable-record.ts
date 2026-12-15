// The sentence an unreadable row is answered with, in one place because two surfaces send it.
//
// Its own module rather than a line in generic-messages.ts: those four are the package's catch-all
// sentences for a failure it has nothing to say about, and this one says something specific. It is
// separate from error-middleware.ts for the other reason - that module imports express, and the
// seller's withdrawals panel renders this sentence too, so it has to be importable from a client
// component without dragging a server framework into the bundle.
/**
 * The sentence both unreadable-row branches send.
 *
 * One sentence, because the class is one class: a row on our side that the client cannot read or
 * convert, reached through a read or through a write. It has to be true on both arms - a `findMany`
 * that throws, and an `update` that throws with the change not persisted - so it cannot promise the
 * account is unchanged, which is what both arms used to say and what was false on the write arm:
 * a delete whose returning read fails has already happened. What it can say is the limit (what
 * changed cannot be confirmed), the dead end (a retry cannot clear it) and the way out (support,
 * because a record has to be repaired).
 *
 * Exported so the seller's withdrawals panel prints this sentence rather than a second one beside
 * it: two sentences on one screen about one failure is how a reader is told two different things.
 */
export const RECORD_UNREADABLE_MESSAGE =
  "Something on our side could not be read, so this could not be completed. We cannot confirm what changed on your account, and trying again will not clear it: a record has to be repaired, so please contact support.";

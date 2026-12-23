// Prisma refusing to convert a stored value, and the field it named.
//
// `P2032` is "failed to deserialize a column": the value in the database is not the type the
// schema declares, so the read throws instead of returning the row. The ways it happens in this
// tree are all writes that never went through the typed client - a hand edit, a restore, a
// seeded demo row - because Prisma converts on the way in and refuses anything it cannot.
//
// Readers in more than one app need the same two answers about it (is this that failure, and
// which field), and they are kept here rather than in any of them so a third cannot answer it
// differently. It was `apps/order-service/src/utils/conversion-failure.ts` first, and that path
// still re-exports it so the wallet's callers are unchanged; it moved when the seller
// dashboard's money chart needed the same answer in another service.

/**
 * The class is "a stored value the schema cannot read", not "a deserialisation failure".
 *
 * Two driver codes belong to it. `P2032` is a column that failed to deserialize; `P2023` is
 * inconsistent column data generally - the same wrong stored value seen through a different read,
 * and also a malformed id the driver cannot turn into the declared type. Both mean the row is
 * unreadable to the typed client for a reason no query can filter around, so a reader that treats
 * one as ordinary rethrows on a row it exists to name.
 *
 * `P2023` is what the driver actually raises for a stored date it cannot convert, and the parsers
 * beside this predicate were written for it - `conversionFieldOf` reads `for the field '...'` with
 * a comment saying so, and `conversionValueOf` reads `Failed to convert '...' to`. Recognising only
 * P2032 meant those two could describe an error this function refused to classify.
 *
 * A widening: every error that classified before still classifies, and nothing is tightened.
 */
// The arms live in `error-classification.ts` beside the rest of the family, so that one place
// orders a code before a message and can say which one answered. Re-exported rather than moved,
// because readers in more than one app import it from here.
export { isConversionFailure, conversionFailureArm } from "./error-classification";

/**
 * The value the database held, as Prisma quotes it back.
 *
 * Two shapes, and both are Prisma's own: a required column it could not deserialize says
 * `found incompatible value of "null"`, and an inconsistent column says
 * `Failed to convert '"not-a-date-mizan-1901"' to 'DateTime'` - the value wrapped in its own
 * quotes inside the message's quotes. A reader that wants to tell a person *what* is stored
 * needs this half as much as the field, and answering "a field is wrong" is the report this
 * exists to replace.
 *
 * Null rather than a guess when neither shape is there: a sentence that says the value is
 * unknown is honest, and one that invents a value sends someone looking for it.
 */
export const conversionValueOf = (error: any): string | null => {
  const message = String(error?.message ?? "");
  const incompatible = /found incompatible value of "([^"]*)"/.exec(message);
  if (incompatible) return incompatible[1];
  const failed = /Failed to convert '"?([^"']*)"?' to/.exec(message);
  if (failed) return failed[1];
  return null;
};

/**
 * The field the failure names, as the error spells it.
 *
 * Prisma's message is `Error converting field "helpRequestId" of expected non-nullable type
 * "String", found incompatible value of "null"`. The quoted form is the one to trust; the bare
 * form is accepted because a wrapped or re-thrown error can lose the quotes, and a report that
 * says "a field" rather than which field is the report this exists to replace.
 */
export const conversionFieldOf = (error: any): string => {
  const message = String(error?.message ?? "");
  // P2023's shape, which names the field at the end of the sentence: `Failed to convert
  // '"not-a-date"' to 'DateTime' for the field 'openedAt'.` Single quotes, and the value carries
  // its own pair inside them.
  const named = /for the field '([^']+)'/.exec(message);
  if (named) return named[1];
  const quoted = /Error converting field "([^"]+)"/.exec(message);
  if (quoted) return quoted[1];
  // The unquoted form only counts when a connective follows it, which is Prisma's own sentence
  // shape (`field helpRequestId of expected ...`). Without that, "Error converting field of
  // something" answers "of" - a field name that does not exist, which is worse than saying the
  // reader could not narrow it.
  const bare = /Error converting field ([A-Za-z0-9_.]+) (?:of|to)\b/.exec(message);
  return bare ? bare[1] : "unknown";
};

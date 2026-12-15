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

export const isConversionFailure = (error: any): boolean =>
  error?.code === "P2032" || /Error converting field/i.test(String(error?.message ?? ""));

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
  const quoted = /Error converting field "([^"]+)"/.exec(message);
  if (quoted) return quoted[1];
  // The unquoted form only counts when a connective follows it, which is Prisma's own sentence
  // shape (`field helpRequestId of expected ...`). Without that, "Error converting field of
  // something" answers "of" - a field name that does not exist, which is worse than saying the
  // reader could not narrow it.
  const bare = /Error converting field ([A-Za-z0-9_.]+) (?:of|to)\b/.exec(message);
  return bare ? bare[1] : "unknown";
};

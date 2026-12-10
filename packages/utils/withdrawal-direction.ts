// The directions a statement row can actually hold.
//
// `direction` is a free-form `String` in the schema (prisma/schema.prisma:1376), so nothing
// in the database stops a third word reaching the statement card. The display already
// refuses to sign a word it cannot read (c37898d0, "the statement refuses to sign a
// direction it cannot read"): an unreadable row prints its figure with no sign and neutral
// ink rather than guessing. That is the right behaviour for a row that has already been
// written. This is the other half - the set the writers are held to - so a third word cannot
// arrive by accident and only has to be handled when it is meant.
//
// credit  money moved into the seller's balance
// debit   money moved out of it
export const STATEMENT_DIRECTIONS = ["credit", "debit"] as const;

export type StoredStatementDirection = (typeof STATEMENT_DIRECTIONS)[number];

const STORED_DIRECTIONS = new Set<string>(STATEMENT_DIRECTIONS);

/** The direction a stored word names, or null when this set does not contain it. */
export const storedDirectionOf = (value?: string | null): StoredStatementDirection | null => {
  const word = String(value ?? "");
  return STORED_DIRECTIONS.has(word) ? (word as StoredStatementDirection) : null;
};

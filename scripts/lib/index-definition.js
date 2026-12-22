// Whether the index on a collection is the one a script means to have built.
//
// Creating an index answers ok even when an index of that name already exists, and listing the
// collection answers names. Neither answers the question the deploy actually asks - is the index
// here the one this script builds - so a name-only check reported "already present; nothing to do"
// over an index with the same name and a different predicate, exited 0, and left the guard absent
// while the deploy log said the step was done.
//
// The comparison is on the definition, not on the name: the key, the uniqueness and the partial
// filter. A difference is refused rather than repaired, because dropping an index is a decision
// about a live collection and not something a deploy step should take on its own.
const canonicalKey = (key) =>
  Object.entries(key ?? {})
    .map(([field, direction]) => [String(field), Number(direction)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

// Mongo answers the stored filter with the same shape the create sent, but not the same key order,
// and a `$in` list can come back in another order. Both are the same filter.
const canonicalValue = (value) => {
  if (Array.isArray(value)) return value.map(canonicalValue).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((out, key) => ({ ...out, [key]: canonicalValue(value[key]) }), {});
  }
  return value;
};

/**
 * True when `stored` is the index `expected` describes: same key, same uniqueness, same partial
 * filter. A stored index with no filter and an expected one with a filter is not the same index.
 */
const sameIndex = (stored, expected) => {
  if (!stored || !expected) return false;
  if (JSON.stringify(canonicalKey(stored.key)) !== JSON.stringify(canonicalKey(expected.key))) return false;
  if (Boolean(stored.unique) !== Boolean(expected.unique)) return false;
  return (
    JSON.stringify(canonicalValue(stored.partialFilterExpression ?? null)) ===
    JSON.stringify(canonicalValue(expected.partialFilterExpression ?? null))
  );
};

/** The message a refused run prints: what is there, what this script builds, and what to do. */
const definitionMismatchMessage = (collection, expected, stored) =>
  [
    `${expected.name} exists on ${collection}, but it is not the index this script builds.`,
    `  stored: ${JSON.stringify({ key: stored?.key ?? null, unique: Boolean(stored?.unique), partialFilterExpression: stored?.partialFilterExpression ?? null })}`,
    `  wanted: ${JSON.stringify({ key: expected.key ?? null, unique: Boolean(expected.unique), partialFilterExpression: expected.partialFilterExpression ?? null })}`,
    `The index of that name is not the guard, so this run is refused rather than reported as done.`,
    `Drop it by hand (db.${collection}.dropIndex(${JSON.stringify(expected.name)})) once you have decided the existing one is wrong, then run this again.`,
  ].join("\n");

module.exports = { sameIndex, definitionMismatchMessage };

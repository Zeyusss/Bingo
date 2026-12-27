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
  // Sparse is part of the definition, not a detail of it: a unique index on `emailNormalised`
  // that is not sparse permits exactly one document without the field, which is the shape that
  // cannot be built over the rows written before the column existed. Left out of this comparison,
  // a probe would accept that index as the guard.
  if (Boolean(stored.sparse) !== Boolean(expected.sparse)) return false;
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

/**
 * What a script should do about the index it found, as one answer instead of a branch.
 *
 * `sameIndex` answers a yes-or-no about a definition; the script then has three things to do with
 * that answer - create, report done, or refuse - and the exit code that goes with each. Keeping the
 * three in the script meant no case could drive the refusal: the script needs a MongoDB client, so
 * the branch that returns 1 was only ever checked as source text, and a mutation that made it
 * unreachable left every case green. The decision returns the code the caller must exit with, so a
 * case asserts the exit each outcome produces rather than the shape of a branch.
 *
 * `action` is "create" when nothing of that name is stored, which is not a refusal and has no code:
 * the caller goes on to build the index, and `code` is null so a caller that exits on it by mistake
 * fails loudly instead of exiting 0 over an index it never built.
 *
 * `collection` is a parameter rather than a constant because the refusal's message names it, and a
 * message that names the wrong collection tells a person to drop an index on a collection this
 * script never touched. It was hardcoded to `order_cases` while this was one script's decision;
 * three scripts ask for the decision now and two of them build on other collections, so the name
 * travels with the call and a case holds the message to it.
 */
const decideExistingIndex = (stored, expected, collection) => {
  if (!stored) return { action: "create", code: null, message: "" };
  if (sameIndex(stored, expected)) {
    return { action: "done", code: 0, message: `${expected.name} is already present, and it is the index this script builds; nothing to do.` };
  }
  return { action: "refuse", code: 1, message: definitionMismatchMessage(collection, expected, stored) };
};

// The two indexes whose shape more than one reader has to agree on: the script that builds one,
// and the boot check that refuses to serve without it. Declared here rather than in each, because
// a check comparing against its own copy of the shape is how an index of the right name with the
// wrong filter passes - the fault this module exists for.
//
// The name is what the create sends; the comparison above deliberately ignores it, so a
// hand-written createIndex of the right shape is a correct database.
const OPEN_CASE_INDEX = {
  key: { orderId: 1 },
  name: "order_cases_one_open_per_order",
  unique: true,
  partialFilterExpression: { status: { $in: ["open", "awaiting_seller"] } },
};

const EMAIL_NORMALISED_INDEX = {
  key: { emailNormalised: 1 },
  name: "emailNormalised_one_account_per_address",
  unique: true,
  sparse: true,
};

// The rail's reference index, which is one name and no shape: the withdrawal index's matcher
// compares the filter and the keys and deliberately ignores the name, so what the create script
// and the boot check have to agree on is the string they send and look for. It lived twice - here
// and in apps/order-service/src/utils/withdrawal-reference-index.ts - and a copy of a name is a
// copy that can be edited on one side.
const WITHDRAWAL_REFERENCE_INDEX_NAME = "withdrawal_requests_one_reference_per_shop";

module.exports = {
  sameIndex,
  definitionMismatchMessage,
  decideExistingIndex,
  OPEN_CASE_INDEX,
  EMAIL_NORMALISED_INDEX,
  WITHDRAWAL_REFERENCE_INDEX_NAME,
};

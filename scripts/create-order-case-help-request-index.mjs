// One case per help request, and only where a case carries one: the partial unique index Prisma
// cannot declare.
//
// `order_cases.helpRequestId` was declared `@unique` in the schema. In MongoDB a unique index
// treats a missing value as a value, so that declaration allowed exactly one case document in the
// whole database to lack a help request: the second insert failed with E11000 and the order got no
// case document at all. The constraint nobody meant was "at most one caseless case, ever".
//
// The shape it was refusing is real rather than hypothetical. `cases.ts:991` is the only
// `order_cases.create` in the service and it writes `helpRequestId` unconditionally at :994 against
// a required field, so a case document without one cannot be written through Prisma - it comes from
// direct database work, the same origin as the orphaned orders the sweep lists. Making the index
// partial says what the schema meant: unique among the rows that carry a help request, and any
// number of rows without one.
//
// The failure this does not fix, said here so the next reader does not think it did: an unexpected
// error out of `openCase` is not swallowed - its catch handles CaseAlreadyClaimed and write
// conflicts with one retry and rethrows everything else, which reaches the route as a 500 - but the
// 500 carries no order id, so the incident is unattributable rather than silent. That is a separate
// change at that catch.
//
// Prisma cannot express a partial index, and the schema can no longer declare the plain one, so this
// runs as a deploy step by hand, after the push:
//
//   node scripts/create-order-case-help-request-index.mjs
//
// Data-touching: it drops the plain unique index Prisma created for `@unique` before it builds the
// partial one, because the two cannot both exist on the same key. Running it twice is safe.
import { PrismaClient } from "@prisma/client";
import { decideExistingIndex } from "./lib/index-definition.js";

const COLLECTION = "order_cases";
const INDEX_NAME = "order_cases_help_request_only_when_set";
// Prisma's default name for a single-field unique index. Named here rather than discovered so the
// drop is a decision a reader can see; if the collection carries a different name for the same key
// the script says so instead of leaving two indexes on one field.
const PLAIN_UNIQUE_NAME = "helpRequestId_1";
const prisma = new PrismaClient();

const indexes = async () => {
  try {
    const result = await prisma.$runCommandRaw({ listIndexes: COLLECTION });
    return (result?.cursor?.firstBatch ?? []).map((index) => ({
      name: String(index?.name ?? ""),
      key: index?.key ?? {},
      unique: Boolean(index?.unique),
      // Kept for the plain-index check below, which asks only whether a filter is there; the
      // definition itself is what the comparator reads, so it travels too.
      partial: Boolean(index?.partialFilterExpression),
      partialFilterExpression: index?.partialFilterExpression ?? null,
    }));
  } catch (error) {
    if (String(error?.message ?? error).includes("ns does not exist")) return [];
    throw error;
  }
};

// The rows that would block the build: two cases on one help request. Read rather than assumed, so a
// refusal names the request instead of saying "duplicate key".
const blockingGroups = async () => {
  const answer = await prisma.$runCommandRaw({
    aggregate: COLLECTION,
    pipeline: [
      // The same predicate the index is built with, not a neighbour of it: a null value EXISTS in
      // Mongo, so `$ne: null` and `{ $exists: true }` disagree about exactly the row shape this
      // script exists for - a case document written by hand with the field set to null. The scan
      // would report no blocking rows and the index would then refuse the second one.
      { $match: { helpRequestId: { $type: "objectId" } } },
      { $group: { _id: "$helpRequestId", n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
      { $limit: 20 },
    ],
    cursor: {},
  });
  return answer?.cursor?.firstBatch ?? [];
};

const main = async () => {
  // One definition, used for the create and for the comparison. Two spellings of one index is how a
  // check passes over a shape the create never sent.
  const wanted = {
    key: { helpRequestId: 1 },
    name: INDEX_NAME,
    unique: true,
    // Only the rows that carry a real help request id, and `$type: "objectId"` rather than
    // `$exists: true` because a null value exists: with `$exists` a document written by hand with
    // `helpRequestId: null` is inside the index and indexed on null, so the second one collides with
    // E11000 - the exact failure this index is meant to remove. The predicate here and the one in
    // the scan above are the same expression on purpose; a script that counts one set of rows and
    // indexes another reports success over a collection it will then refuse.
    partialFilterExpression: { helpRequestId: { $type: "objectId" } },
  };
  const present = await indexes();
  const existing = present.find((index) => index.name === INDEX_NAME);
  // The name is not the guard. An index of this name with another predicate - the plain unique
  // index `@unique` produced, or a `$exists` filter from an earlier version of this script - would
  // be reported as done while the collection kept the constraint this script exists to remove.
  // The decision and the exit that goes with it come from the library, so a case can drive all
  // three outcomes without a database; this function only prints and exits what it is told.
  const decision = decideExistingIndex(existing, wanted, COLLECTION);
  if (decision.action === "refuse") {
    console.error(decision.message);
    return decision.code;
  }
  if (decision.action === "done") {
    console.log(decision.message);
    return decision.code;
  }

  const groups = await blockingGroups();
  if (groups.length > 0) {
    console.error("Refused: two case documents already share one help request.");
    for (const group of groups) {
      console.error(`SHARED ${String(group?._id ?? "")} on ${group?.n} case(s)`);
    }
    console.error("Nothing was changed. A person decides which case keeps the request before this index can be built.");
    return 1;
  }

  const plain = present.find((index) => index.name === PLAIN_UNIQUE_NAME);
  const otherUniqueOnField = present.find(
    (index) =>
      index.name !== PLAIN_UNIQUE_NAME &&
      index.unique &&
      !index.partial &&
      Object.keys(index.key ?? {}).length === 1 &&
      Object.keys(index.key ?? {})[0] === "helpRequestId",
  );
  if (!plain && otherUniqueOnField) {
    console.error(
      `Refused: ${otherUniqueOnField.name} is a plain unique index on helpRequestId and this script only knows how to drop ${PLAIN_UNIQUE_NAME}. Drop it by hand, then run this again.`,
    );
    return 1;
  }

  if (plain) {
    await prisma.$runCommandRaw({ dropIndexes: COLLECTION, index: PLAIN_UNIQUE_NAME });
    // Between this line and the create below, helpRequestId carries no uniqueness at all, so the
    // script is meant to run before the service serves and not against a live traffic window: a
    // concurrent pair of opens of one help request would both land in that gap.
    console.log(`Dropped ${PLAIN_UNIQUE_NAME}, the plain unique index \`@unique\` produced.`);
  }

  try {
    await prisma.$runCommandRaw({
      createIndexes: COLLECTION,
      indexes: [
        wanted,
      ],
    });
  } catch (error) {
    console.error(`Could not create ${INDEX_NAME}: ${String(error?.message ?? error)}`);
    return 1;
  }

  const after = await indexes();
  if (!after.some((index) => index.name === INDEX_NAME)) {
    console.error(`The reply said ok but ${INDEX_NAME} is not on ${COLLECTION}.`);
    return 1;
  }
  console.log(`Created ${INDEX_NAME} on ${COLLECTION}: unique on helpRequestId where it is an ObjectId.`);
  return 0;
};

main()
  .then((code) => prisma.$disconnect().then(() => process.exit(code)))
  .catch(async (error) => {
    console.error(String(error?.message ?? error));
    await prisma.$disconnect();
    process.exit(1);
  });

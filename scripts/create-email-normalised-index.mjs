// One account per address, as the product compares addresses.
//
// `users.emailNormalised` and `sellers.emailNormalised` hold the address trimmed and lowercased,
// and every identity lookup asks for an equality on that value (packages/utils/email.ts). Two
// things follow, and this script is the second of them.
//
// The index is unique, because without it two concurrent registrations can both pass the
// existence check and both create: `email` is unique per EXACT string, so "Zeyad@Example.com" and
// "zeyad@example.com" are two rows the unique index on `email` is happy with. The check-then-write
// in the registration and verify routes is a race, and the database has to be the thing that
// settles it - which is what a unique index on the compared value does.
//
// The index is SPARSE, because the column arrived after the data. MongoDB indexes a missing field
// as null, so a plain unique index would permit exactly one document without a value and would
// fail to build against a collection where every row lacks it (E11000). `{ unique: true, sparse:
// true }` indexes only the documents that carry the field: any number of pre-backfill rows are
// allowed, and a second row carrying the same value is refused. That is the shape that lets this
// index exist before the backfill rather than after it, and it is why the lookup asks for two
// rows: a sparse index cannot promise the value is unique across rows that have not been
// backfilled yet, so the refusal branch in packages/utils/email.ts is still the guard for those.
//
// Prisma cannot declare a sparse unique index, so `prisma db push` never creates it and
// schema.prisma carries a plain `@@index` - the ordinary lookup's index, not the guard. This is
// the same pattern as scripts/create-order-number-index.mjs,
// scripts/create-open-case-index.mjs and scripts/create-withdrawal-reference-index.mjs: the
// indexes Prisma cannot express live in a script a person runs at deploy time.
//
//   node scripts/create-email-normalised-index.mjs            # create both indexes
//   node scripts/create-email-normalised-index.mjs --verify    # check only; exit 1 when missing
//
// Running it twice is safe: an index of the right shape is reported as present and nothing is
// written. A duplicate already in the data is refused with the ids, because which row keeps an
// address is a person's decision and deleting a row to make a build pass removes an account.
import { PrismaClient } from "@prisma/client";

const COLLECTIONS = ["users", "sellers"];
const FIELD = "emailNormalised";
const INDEX_NAME = `${FIELD}_one_account_per_address`;

if (!process.env.DATABASE_URL) {
  console.error(
    "No DATABASE_URL in this environment, so nothing was read or written. This step runs where the database is: set DATABASE_URL to the stack you are about to deploy and run it again.",
  );
  process.exit(2);
}

const VERIFY = process.argv.slice(2).includes("--verify");
const prisma = new PrismaClient();

const listIndexes = async (collection) => {
  try {
    const result = await prisma.$runCommandRaw({ listIndexes: collection });
    return result?.cursor?.firstBatch ?? [];
  } catch (error) {
    // A collection that has never been written has no indexes to list.
    if (String(error?.message ?? error).includes("ns does not exist")) return [];
    throw error;
  }
};

// By shape, not by name: a hand-written createIndex with another name is a correct database.
const isOneAccountPerAddress = (index) => {
  if (index?.unique !== true || index?.sparse !== true || !index?.key) return false;
  const keyed = Object.keys(index.key);
  if (keyed.length !== 1 || keyed[0] !== FIELD) return false;
  return Math.abs(Number(index.key[FIELD])) === 1;
};

// The rows that would stop the build, named: an address two documents both carry.
const duplicates = async (collection) => {
  const answer = await prisma.$runCommandRaw({
    aggregate: collection,
    pipeline: [
      { $match: { [FIELD]: { $type: "string" } } },
      { $group: { _id: `$${FIELD}`, n: { $sum: 1 }, ids: { $push: { $toString: "$_id" } } } },
      { $match: { n: { $gt: 1 } } },
      { $sort: { n: -1, _id: 1 } },
      { $limit: 25 },
    ],
    cursor: { batchSize: 25 },
  });
  // An unreadable reply is not an empty list: `?? []` reported a database this run never read as a
  // collection with no colliding addresses, and the colliding rows are the whole reason it aggregates.
  const batch = answer?.cursor?.firstBatch;
  if (answer?.ok !== 1 || !Array.isArray(batch)) {
    throw new Error("the aggregate did not answer with { cursor: { firstBatch: [] }, ok: 1 }");
  }
  return batch;
};

const verify = async () => {
  const problems = [];
  for (const collection of COLLECTIONS) {
    const indexes = await listIndexes(collection);
    if (!indexes.some(isOneAccountPerAddress)) {
      const names = indexes.map((index) => index?.name).filter(Boolean).join(", ");
      problems.push(
        `${collection} has no sparse unique index on (${FIELD}) - found ${names || "none"}`,
      );
    }
  }
  if (problems.length) {
    for (const problem of problems) console.error(`MISSING ${problem}`);
    console.error("");
    console.error("Without it, two concurrent registrations can both create an account for one");
    console.error("address, because `email` is unique per exact string and the case variants");
    console.error("differ. Run: node scripts/create-email-normalised-index.mjs");
    return 1;
  }
  console.log(`one account per address: sparse unique index on ${FIELD} in ${COLLECTIONS.join(" and ")}`);
  return 0;
};

const create = async () => {
  let problems = 0;
  const created = [];
  const refused = [];
  for (const collection of COLLECTIONS) {
    const before = await listIndexes(collection);
    const existing = before.find(isOneAccountPerAddress);
    if (existing) {
      console.log(`${collection}: ${String(existing.name)} is already present; nothing to create.`);
      continue;
    }
    try {
      await prisma.$runCommandRaw({
        createIndexes: collection,
        indexes: [
          { key: { [FIELD]: 1 }, name: INDEX_NAME, unique: true, sparse: true },
        ],
      });
      created.push(collection);
      console.log(`${collection}: created ${INDEX_NAME} (unique, sparse) on ${FIELD}.`);
    } catch (error) {
      const message = String(error?.message ?? error);
      if (message.includes("E11000") || message.toLowerCase().includes("duplicate")) {
        console.error(
          `${collection}: refused - two or more rows already carry the same ${FIELD}, so the index cannot be built until a person decides which row keeps the address.`,
        );
        const groups = await duplicates(collection);
        for (const group of groups) {
          console.error(`  COLLIDES  ${collection}  ${JSON.stringify(group._id)}  x${group.n}`);
          for (const id of group.ids ?? []) console.error(`    ${collection}/${id}`);
        }
        console.error("");
        console.error(
          "Nothing was deleted and no row was changed. This is the decision the refusal branch in",
        );
        console.error("packages/utils/email.ts reports at login: one address, two accounts.");
        problems += 1;
        refused.push(collection);
        continue;
      }
      throw error;
    }
  }
  if (problems) {
    // A half-applied run is a state an operator has to know about rather than infer: one
    // collection may carry the guard while the other does not.
    const did = created.length
      ? `created in ${created.join(" and ")}`
      : "created in neither collection";
    console.error("");
    console.error(
      `Half applied: ${did}; refused in ${refused.join(" and ")}. The refused collection has no guard until the collision is settled, so run this again after it is.`,
    );
    return 1;
  }
  console.log(
    "Done. This is a manual deploy step: it is not run by CI, and a fresh database needs it once.",
  );
  return 0;
};

(VERIFY ? verify() : create())
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    await prisma.$disconnect();
    console.error(`The index step could not finish: ${String(error?.message ?? error)}`);
    process.exit(2);
  });

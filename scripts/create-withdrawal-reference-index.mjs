// One rail transfer per request: the partial unique index Prisma cannot declare.
//
// `withdrawal_requests.payoutReference` holds the rail's own transaction id, typed by the
// admin from the rail's confirmation. Nothing looks a request up by it, so without an index
// the same id can land on two approved requests of one shop: both rows read paid, the ledger
// carries two debits, the seller received one transfer, and nothing anywhere can tell that
// from a shop that was paid twice.
//
// The filter is the rows that carry a reference, because MongoDB indexes a missing field as
// null and a plain unique index would then allow one unpaid request per shop and refuse the
// second (`@@unique([shopId, payoutReference])` measured on a real server: E11000 on the
// second pending row). Prisma cannot express a partial index, so this runs by hand as a
// deploy step, after the push:
//
//   node scripts/check-shared-payout-references.mjs   # must exit 0 first
//   node scripts/create-withdrawal-reference-index.mjs
//
// Creating it twice is safe: an identical index is reported as existing. `prisma db push`
// does not drop it on a later deploy (measured: a push that finds the schema in sync leaves
// an index it does not declare in place), but a deploy that runs this script again costs
// nothing.
import { PrismaClient } from "@prisma/client";
import {
  decideExistingIndex,
  WITHDRAWAL_REFERENCE_INDEX_NAME,
} from "./lib/index-definition.js";
import { classifyIndexCreateFailure } from "./lib/index-create-error.js";

// Not a literal here: the boot check that refuses to serve without this index looks for the same
// name, and it reads it from the same module. Two copies of a name is one edit away from a service
// that boots over a database this script never touched.
const COLLECTION = "withdrawal_requests";
const INDEX_NAME = WITHDRAWAL_REFERENCE_INDEX_NAME;
const prisma = new PrismaClient();

// What is actually on the collection, read rather than inferred from a reply: creating an
// index that exists answers ok:1 with no error, so a second run would print "Created" again.
const listIndexes = async () => {
  try {
    const result = await prisma.$runCommandRaw({ listIndexes: "withdrawal_requests" });
    return result?.cursor?.firstBatch ?? [];
  } catch (error) {
    // A collection that has never been written has no indexes to list.
    if (String(error?.message ?? error).includes("ns does not exist")) return [];
    throw error;
  }
};

/**
 * The groups that would block the build, read the way the check script reads them.
 *
 * Kept in step with scripts/check-shared-payout-references.mjs: the same `$gt: ""`
 * match and the same (shopId, payoutReference) grouping. A refusal that names the
 * shop and the reference is the difference between a person fixing it at 2am and a
 * person running a second script to find out what this one already knew.
 */
const blockingGroups = async () => {
  const answer = await prisma.$runCommandRaw({
    aggregate: "withdrawal_requests",
    pipeline: [
      { $match: { payoutReference: { $gt: "" } } },
      {
        $group: {
          _id: { shopId: "$shopId", payoutReference: "$payoutReference" },
          n: { $sum: 1 },
        },
      },
      { $match: { n: { $gt: 1 } } },
      { $limit: 20 },
    ],
    cursor: {},
  });
  // An unreadable reply is not an empty list: `?? []` reported a database this run never read as a
  // collection with nothing blocking, and the named rows are the whole reason the aggregate is here.
  const batch = answer?.cursor?.firstBatch;
  if (answer?.ok !== 1 || !Array.isArray(batch)) {
    throw new Error("the aggregate did not answer with { cursor: { firstBatch: [] }, ok: 1 }");
  }
  return batch;
};

// An id from an aggregate reply as the hex string the rows use: a raw reply does
// not always carry a live ObjectId, and String() on one renders "[object Object]".
const asId = (value) => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value.toHexString === "function") return value.toHexString();
  if (typeof value.$oid === "string") return value.$oid;
  return String(value);
};

const main = async () => {
  // The filter is `$gt: ""` and not `$type: "string"`, which says the same thing and breaks the
  // boot check: Prisma reads a `$`-prefixed key in a raw reply as a tagged value, so listIndexes
  // throws "Unknown tagged value" on the index it is meant to assert. Only the rows that carry a
  // reference are covered - BSON sorts a missing field and a null below every string.
  const wanted = {
    key: { shopId: 1, payoutReference: 1 },
    name: INDEX_NAME,
    unique: true,
    partialFilterExpression: { payoutReference: { $gt: "" } },
  };
  const present = (await listIndexes()).find((index) => String(index?.name ?? "") === INDEX_NAME);
  // The name is not the guard: an index of this name over a different key or filter is the case
  // this script used to report as done while the shop could collide on one reference. The decision
  // and the exit that goes with it come from the library, so a case can drive all three outcomes
  // without a database; this function only prints and exits what it is told.
  const decision = decideExistingIndex(present, wanted, COLLECTION);
  if (decision.action === "refuse") {
    console.error(decision.message);
    return decision.code;
  }
  if (decision.action === "done") {
    console.log(decision.message);
    return decision.code;
  }

  try {
    await prisma.$runCommandRaw({
      createIndexes: "withdrawal_requests",
      indexes: [
        wanted,

      ],
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    if (message.includes("E11000") || message.toLowerCase().includes("duplicate")) {
      console.error("Refused: one shop already has two requests carrying the same rail reference.");
      let groups = [];
      try {
        groups = await blockingGroups();
      } catch (readError) {
        // The refusal itself is the finding; a read that fails must not hide it.
        console.error(`(the groups that blocked it could not be read: ${String(readError?.message ?? readError)})`);
      }
      for (const group of groups) {
        const shop = asId(group?._id?.shopId);
        const reference = asId(group?._id?.payoutReference);
        console.error(`SHARED ${reference} on shop ${shop} (${group?.n} requests)`);
      }
      console.error("");
      // Two different sentences for whoever reads the pipeline at 2am: nothing
      // changed, and the guard they think is protecting them is not running. The
      // deploy stops here, so the running code is the previous image, without it.
      console.error("The release did not go out. withdrawal_requests has no partial unique index on");
      console.error("(shopId, payoutReference), so the new image never started: the pods still serving");
      console.error("are the old ones, and the guard is absent on the code that is running.");
      console.error("A person decides which request the rail paid -");
      console.error("node scripts/check-shared-payout-references.mjs prints the rows of each group -");
      console.error("because deleting a row removes the record of money that moved.");
      return 1;
    }
    // A rename leaves the old index in place, and the server refuses to create a second index on
    // the same key under a new name: Error code 85, IndexOptionsConflict. Through Prisma that
    // arrives as P2010 with the server's own sentence inside it, and it used to fall through to
    // the outer catch, which printed "could not read the database" - so an operator checked
    // connectivity and credentials while the cause was the old index sitting on the collection.
    // Nothing failed to be read here, and the sentence has to say so. Which failure this is comes
    // from `scripts/lib/index-create-error.js`, so the branch is pinned by a case that needs no
    // database rather than by this script, which nothing can import.
    const failure = classifyIndexCreateFailure(message);
    if (failure.kind === "stale-index") {
      const oldName = failure.oldName;
      console.error(
        oldName
          ? `Refused: withdrawal_requests already carries an index on the same key under the name ${oldName}.`
          : "Refused: withdrawal_requests already carries an index on the same key under another name, and the server did not name it.",
      );
      console.error(
        `The server will not create ${INDEX_NAME} beside it. Drop ${oldName ?? "the old index"}, or rename INDEX_NAME back to it, and run this again.`,
      );
      console.error("Nothing changed: the index this script builds is not on the collection.");
      // The same code the outer catch used: 2 means nothing was measured, and this run measured
      // exactly one thing - the old index is there under a name this script does not build.
      return 2;
    }
    throw error;
  }

  // The reply said ok; the collection says whether it is there.
  if (!(await listIndexes()).some((index) => String(index?.name ?? "") === INDEX_NAME)) {
    console.error(`${INDEX_NAME} is not on withdrawal_requests after the create. Check the server log before deploying.`);
    return 1;
  }
  console.log(`Created ${INDEX_NAME}: one rail transfer can be recorded on one request per shop.`);
  return 0;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    // 2, not 1: 1 means the index was refused because rows already share a reference, and a run that
    // could not read the collection has refused nothing.
    console.error(`the index step could not read the database: ${String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error)}`);
    console.error("Nothing was measured: the index is neither created nor refused.");
    await prisma.$disconnect();
    process.exit(2);
  });

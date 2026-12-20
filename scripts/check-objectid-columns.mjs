// The columns below, checked for rows that are not an ObjectId - the ones where a typed read misses
// a row and answers cleanly while doing it.
//
// Nine of the schema's 159 `@db.ObjectId` columns, chosen rather than sampled: every one of them is
// filtered on by a read in the order and case paths, where a miss is a guard that lets something
// through instead of refusing it. The rest are not covered, and this file does not claim they are -
// a check that says "every column" over a table of nine is the defect this table's own history is
// about, where the sentence citing it ("the only mixed column is orderId") rested on an instrument
// that never looked at the other four.
//
//   DATABASE_URL='mongodb://...' node scripts/check-objectid-columns.mjs
//
// Prisma converts a 24-hex string to an ObjectId on write, and refuses anything else with
// P2023, so no writer in this tree can store a string in one of these columns. A string that
// is there anyway was written outside the app - a hand-seeded demo row, a restore, a one-off
// script - and it is invisible to every read that filters on that column, because the filter
// carries an ObjectId and Mongo compares types as well as values. Two clean answers, one of
// them wrong, and nothing in the code says which.
//
// So the question this asks is not "does a read look right" but "is the column one type".
// Exit 0 means every row in every one of these columns is an ObjectId. Exit 1 lists the rows
// that are not, by collection and by column, so a person can decide whether they are scratch
// data to delete or a write path nobody knows about. It reads only.
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/** The columns that carry an ObjectId, and the field a person recognises the row by. */
const COLUMNS = [
  { collection: "order_events", column: "orderId", label: "kind" },
  { collection: "order_cases", column: "orderId", label: "status" },
  { collection: "orders", column: "userId", label: "orderNumber" },
  { collection: "orders", column: "shopId", label: "orderNumber" },
  // The case's own references. A string in any of these makes the case invisible to the reads that
  // join it to its order, its buyer or its shop - the same clean-but-wrong answer one level down.
  { collection: "order_cases", column: "userId", label: "status" },
  { collection: "order_cases", column: "shopId", label: "status" },
  { collection: "order_cases", column: "helpRequestId", label: "status" },
  // The row's own id. A string `_id` cannot be addressed as an ObjectId at all, so the row is
  // invisible to every typed read of its collection rather than to one column's filter - and no
  // update can repair it, which is why it is reported here and left to a person.
  { collection: "orders", column: "_id", label: "orderNumber" },
  { collection: "order_cases", column: "_id", label: "status" },
];

/** How many offending rows to name before the count is left to speak for the rest. */
const SAMPLE = 10;

const typeCounts = async (collection, column) => {
  const answer = await prisma.$runCommandRaw({
    aggregate: collection,
    pipeline: [{ $group: { _id: { $type: `$${column}` }, n: { $sum: 1 } } }],
    cursor: {},
  });
  return answer?.cursor?.firstBatch ?? [];
};

const offending = async (collection, column, label) => {
  const answer = await prisma.$runCommandRaw({
    aggregate: collection,
    pipeline: [
      { $match: { [column]: { $not: { $type: "objectId" } } } },
      { $project: { [column]: 1, [label]: 1 } },
      { $limit: SAMPLE },
    ],
    cursor: {},
  });
  return answer?.cursor?.firstBatch ?? [];
};

/**
 * The value as a person reads it.
 *
 * A raw command answers with Extended JSON, so an ObjectId arrives as `{ $oid: hex }` and a
 * date as `{ $date: iso }`; printing those as JSON puts the shape of the reply on the screen
 * where the id belongs. Anything else is printed as it stands.
 */
const readable = (value) => {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    if (typeof value.$oid === "string") return value.$oid;
    if (typeof value.$date === "string") return value.$date;
    return JSON.stringify(value);
  }
  return String(value);
};

const main = async () => {
  let failed = 0;

  for (const { collection, column, label } of COLUMNS) {
    const counts = await typeCounts(collection, column);
    const total = counts.reduce((sum, entry) => sum + Number(entry.n ?? 0), 0);
    const wrong = counts.filter((entry) => entry._id !== "objectId");

    if (total === 0) {
      console.log(`${collection}.${column}: no rows.`);
      continue;
    }
    if (wrong.length === 0) {
      console.log(`${collection}.${column}: ${total} rows, all objectId.`);
      continue;
    }

    failed += 1;
    const described = wrong.map((entry) => `${entry.n} ${readable(entry._id)}`).join(", ");
    console.error(`${collection}.${column}: ${total} rows, and ${described} - a read that filters on this column misses every row that is not an objectId, and answers cleanly while doing it.`);
    // The counts above are the finding; the rows are the detail. A read that fails here used to throw
    // out of the finding path and exit 2, whose message says nothing was measured over a run that
    // measured this column - so the column is reported either way and the failed listing is said beside
    // it, with the filter to read the rows by hand.
    try {
      for (const row of await offending(collection, column, label)) {
        console.error(`  _id ${readable(row._id)}  ${column} ${readable(row[column])}  ${label} ${readable(row[label])}`);
      }
    } catch (error) {
      const reason = String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error);
      console.error(`  the rows could not be listed (${reason.slice(0, 200)}); read them by hand with this filter: ${column}`);
    }
    const wrongTotal = wrong.reduce((sum, entry) => sum + Number(entry.n ?? 0), 0);
    if (wrongTotal > SAMPLE) console.error(`  ... and ${wrongTotal - SAMPLE} more.`);
  }

  if (failed === 0) {
    console.log("Every column in this table holds ObjectIds, so no read that filters on one is missing a row.");
    return 0;
  }
  console.error(`${failed} of ${COLUMNS.length} columns hold rows that are not ObjectIds. Each row is either scratch data to delete or a write path this app does not have.`);
  return 1;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    // 2, not 1: 1 means rows were found that need repair, and a run that could not read the
    // collection has found nothing.
    console.error(`the check could not read the database: ${String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error)}`);
    console.error("This is not a clean answer and not a list of rows: nothing was measured.");
    await prisma.$disconnect();
    process.exit(2);
  });

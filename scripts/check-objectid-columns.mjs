// The columns below, checked for rows that are not an ObjectId - the ones where a typed read misses
// a row and answers cleanly while doing it.
//
// Seventeen of the schema's 173 `@db.ObjectId` columns, chosen rather than derived. The failure the
// set is for: a read filters on the column, so a value of the wrong type makes that read match
// nothing and answer as if the row were absent - a refusal that reads empty instead of refusing, a
// duplicate check that admits the duplicate, a list that comes back short.
//
// This is a chosen set and not a complete one. A column with that same failure may not be in the
// table, and this file does not claim the other 156 are safe - only that these seventeen are checked.
//
// The last seven the schema gained are the reopen request's six and this cut's one. The reopen
// request's are in that 173 and not in this table: `case_reopen_requests._id`, `.caseId`, `.orderId`,
// `.userId`, `.shopId` and `.decidedBy`. The one this cut added is `withdrawal_requests.paidBy`: the
// admin who paid a request, on its own column since the pay write stopped overwriting the approver's.
// They are named here so the next reader can check the figure without diffing the schema, and they
// are out of the table for the reason every other absent column is out - which of them a read filters
// on, and therefore whether a wrong-typed value there hides a row from a guard, is a classification
// on evidence rather than a count. Nothing about them is claimed safe.
//
// scripts/report-objectid-filters.mjs is the map of those others: it lists every @db.ObjectId column
// a `where:` filters on that this table does not carry, 63 of them at this table's seventeen, and it is a
// report rather than a gate because which of the 63 belong here is a classification, not a count.
// The history it is written against is a sentence citing an instrument that never looked at the rest
// ("the only mixed column is orderId", over a table of nine); the guard against repeating that is a
// set that says what it is, not a set that claims to be everything. Growing it is a classification
// per column, on evidence, and a column that belongs here and is missing is a defect in the table
// rather than a licence to read the absence as safety.
//
// Two kinds of column are deliberately outside it. One whose only predicate is on a write path stays
// out, because a write that silently matches nothing is a different failure from a read that comes
// back empty and lets a guard pass, and one instrument reporting both would describe neither. One
// that no read filters on at all stays out for the same reason: a wrong-typed value there is a value,
// and no read is missing a row because of it.
//
// An entry naming a column the schema no longer declares is a row nobody maintains, and it is the
// one thing this table can check about itself with no database and no inference. The run stops and
// names it before measuring anything: a table that has drifted from the schema cannot say what it
// measured.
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
// Exit 0 means every row in the fifteen reference columns is an ObjectId, and that every row whose own
// `_id` is not one is recorded in scripts/objectid-unaddressable.baseline.json. Exit 1 lists the
// rows that are not, by collection and by column, so a person can decide whether they are scratch
// data to delete or a write path nobody knows about. It reads only.
//
// A row that is not an ObjectId is not one kind of row, and the report used to say only that it was
// a string. A string that is a valid 24-hex literal is convertible: a reader building an ObjectId
// from it lands on the same row the writer meant. A 24-character value that is not hex - an order
// number padded to the length, say - is not convertible at all: the driver throws on it while
// building the id, so the reader fails loudly instead of missing the row. Both were printed as
// "string", and which one a row was decided whether the answer was a repair or a rewrite. Every
// offending row now carries its own verdict, and the column's finding carries the count.
//
// What this still does not check: whether an ObjectId-typed value is the id anybody meant. It reads
// the type and, for a string, whether the driver could parse it - not whether the row points at a
// record that exists. An orphan id of the right type is a different question with its own row.
//
// The two `_id` columns are acceptance-bearing and the other fifteen are not, because they are not
// the same kind of fact. A string `userId`, `shopId`, `helpRequestId` or `orderId` is convertible
// and must be a plain red. A string `_id` cannot be repaired by an update at all - the row cannot
// be addressed as an ObjectId, so the repair is delete, reinsert and rewrite every row that refers
// to it - and one such row is kept on purpose so this guard has a real instance to red against.
// That row is accepted in the baseline the migration already uses, keyed by row id and one
// directionally: more than recorded is a finding named by id, fewer is printed and not failed.
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import { DEFAULT_BASELINE, exitCodeFor, readBaseline, verdict, verdictLines } from "./objectid-unaddressable-baseline.mjs";
import { firstBatch, singleCount } from "./lib/aggregate-reply.js";

const prisma = new PrismaClient();

/** The columns that carry an ObjectId, and the field a person recognises the row by. */
const COLUMNS = [
  { collection: "order_events", column: "orderId", label: "kind" },
  { collection: "order_cases", column: "orderId", label: "status" },
  { collection: "orders", column: "userId", label: "orderNumber" },
  { collection: "orders", column: "shopId", label: "orderNumber" },
  // The shop's withdrawal requests. Both reads on this column are money: the rows the caps count
  // are subtracted from what the wallet offers, so a string here offers the same money twice, and
  // the duplicate-reference guard cannot see the request that already carries the rail's reference.
  { collection: "withdrawal_requests", column: "shopId", label: "status" },
  // The case's own references. A string in any of these makes the case invisible to the reads that
  // join it to its order, its buyer or its shop - the same clean-but-wrong answer one level down.
  { collection: "order_cases", column: "userId", label: "status" },
  { collection: "order_cases", column: "shopId", label: "status" },
  { collection: "order_cases", column: "helpRequestId", label: "status" },
  // The blog path. Each of these is filtered on by a read - the report a seller already filed, a
  // comment list, the like a reader already has, the report a comment already carries - so a string
  // here is the same clean-but-wrong answer: an empty list, or a duplicate check that let one
  // through. They are not on a refusal path, and the repair script does not convert them; see its
  // header for why a report and a repair are not the same set here.
  { collection: "reviewReports", column: "reviewId", label: "reviewType" },
  { collection: "BlogComment", column: "blogId", label: "content" },
  { collection: "BlogLike", column: "blogId", label: "userId" },
  { collection: "BlogCommentReport", column: "commentId", label: "reason" },
  // A user's own notification list: both reads filter on it beside the row's id, so a string here
  // makes the list short for the one person it is about.
  { collection: "notifications", column: "receiverId", label: "title" },
  // The ledger, which is the table the money figures are summed from. Both columns were in
  // scripts/report-objectid-filters.mjs - orderId with twelve `where:` filters behind it - and not in
  // this table, so a plain-string row here was invisible to every typed ledger read while nothing red
  // for it. The evidence that it is not hypothetical is in the reader itself: seller-ledger-write.ts
  // records one shop with "40 refund-ish orders split 34 objectId-typed and 6 string-typed", and pays
  // for a raw either-type match because of it. The classification the header asks for is this: the
  // reads that filter on these columns - readShopLedger, heldMinorForShop, discountMinorForShop,
  // feeUnknownForShop - sum money, and a row they cannot see is a wallet figure that is wrong in the
  // direction nobody can see.
  { collection: "ledger_entries", column: "orderId", label: "entryType" },
  { collection: "ledger_entries", column: "shopId", label: "entryType" },
  // The row's own id. A string `_id` cannot be addressed as an ObjectId at all, so the row is
  // invisible to every typed read of its collection rather than to one column's filter - and no
  // update can repair it, which is why it is reported here and left to a person.
  { collection: "orders", column: "_id", label: "orderNumber" },
  { collection: "order_cases", column: "_id", label: "status" },
];

/**
 * The columns the schema declares as ObjectIds, as `collection.physicalName`.
 *
 * Read from `prisma/schema.prisma` and not from the database, because a query cannot tell a column
 * that was renamed from a collection that has no rows: both answer with nothing. `@@map` gives the
 * collection and `@map` the physical field, so an entry written the way a person reads the database
 * (`orders._id`) resolves to the field that declares it. `OBJECTID_SCHEMA` points it at a copy, which
 * is how the unit case drives a schema that has lost a column.
 */
const schemaColumns = (file = process.env.OBJECTID_SCHEMA || new URL("../prisma/schema.prisma", import.meta.url)) => {
  const text = fs.readFileSync(file, "utf8");
  const found = new Set();
  for (const [, model, body] of text.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^[ \t]*\}/gm)) {
    const collection = body.match(/@@map\("([^"]+)"\)/)?.[1] ?? model;
    for (const [, field, tail] of body.matchAll(/^[ \t]*(\w+)[ \t]+String\??[ \t]+([^\n]*@db\.ObjectId[^\n]*)/gm)) {
      const physical = tail.match(/@map\("([^"]+)"\)/)?.[1] ?? field;
      found.add(`${collection}.${physical}`);
    }
  }
  return found;
};

/**
 * Whether a column is accepted by row id against the baseline rather than failed on sight.
 *
 * A named function because this is a decision about the table, not a property of a string: the case
 * that pins it reads the whole table through `--columns` and compares the two lists, so a widening -
 * `endsWith("Id")`, a hand-written list, `true` - changes the answer it prints and reds there. A
 * predicate the case can only see as a substring can be widened past it: `column === "_id" ||
 * column.endsWith("Id")` contains the substring the old case looked for and softens all fifteen
 * reference columns, whose rows `idRows` never returns and `verdict` therefore passes with zero.
 */
export const isAcceptanceBearing = (column) => column === "_id";

/** How many offending rows to name before the count is left to speak for the rest. */
const SAMPLE = 10;

const typeCounts = async (collection, column) => {
  const answer = await prisma.$runCommandRaw({
    aggregate: collection,
    pipeline: [{ $group: { _id: { $type: `$${column}` }, n: { $sum: 1 } } }],
    cursor: {},
  });
  return firstBatch(answer);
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
  return firstBatch(answer);
};

/**
 * Every row whose own `_id` is not an ObjectId, in the shape the acceptance baseline compares.
 *
 * Not the SAMPLE-limited listing: acceptance is per row id, so a baseline decision cannot be made
 * from the first ten rows of a collection. It is capped at 1000 rows per collection instead, which
 * is a bound on a pathological database rather than a reading - the one this file was written
 * against holds a single unaddressable row. A database past that cap is not silently accepted: the
 * rows beyond it are simply not compared, so the cap is the reason a run could miss one, and the
 * fix at that scale is a person looking, not a larger number here.
 */
const idRows = async (collection, label) => {
  const answer = await prisma.$runCommandRaw({
    aggregate: collection,
    pipeline: [
      { $match: { _id: { $not: { $type: "objectId" } } } },
      { $project: { _id: 1, [label]: 1 } },
      { $limit: 1000 },
    ],
    cursor: {},
  });
  // A reply without a batch is a read that did not happen, and an empty list here means "every row
  // is addressable" - the pass this whole arm exists to withhold. It throws rather than returning
  // nothing, so a broken read is a failure beside the column, not a clean database.
  return firstBatch(answer).map((row) => ({
    rowId: readable(row._id),
    label: readable(row[label]),
    collection,
  }));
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

/**
 * Whether a string is a 24-hex literal, which is the only string shape the driver turns into an id.
 *
 * Case is not part of it: the driver's parser accepts either, and a lowercase-only test would report
 * a convertible row as a thrower.
 */
export const isHex24 = (value) => typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);

/** The row as the report prints it, with the one thing about the value the type count cannot say. */
export const describeOffendingRow = (row, column, label) => {
  const value = row?.[column];
  const note =
    typeof value === "string"
      ? isHex24(value)
        ? "  (a valid 24-hex literal: a reader that builds an ObjectId from it finds this row)"
        : "  (NOT a valid 24-hex literal: a reader that builds an ObjectId from it throws instead of missing it)"
      : "";
  return `  _id ${readable(row?._id)}  ${column} ${readable(value)}  ${label} ${readable(row?.[label])}${note}`;
};

/**
 * How many of a column's string rows the driver cannot parse as an id.
 *
 * Its own query because the type count cannot see it: `string` covers both shapes. A failure here is
 * said beside the finding and not thrown, for the same reason the listing is - the count above has
 * already measured the column, and exit 2 would deny it.
 */
const unparsableStrings = async (collection, column) => {
  const answer = await prisma.$runCommandRaw({
    aggregate: collection,
    pipeline: [
      { $match: { [column]: { $type: "string" } } },
      { $match: { [column]: { $not: { $regex: "^[0-9a-fA-F]{24}$" } } } },
      { $count: "n" },
    ],
    cursor: {},
  });
  // `?? 0` here would say "every one of them is a valid 24-hex literal" over a reply nobody read -
  // the same collapse as `?? []`, one level down: an absent count is not the count zero.
  return singleCount(answer);
};

const main = async () => {
  // The routing, printed as the table it is, with no database: which columns are acceptance-bearing
  // and which are not. This is what the unit case compares, so the decision is pinned as an answer
  // over seventeen entries rather than as three strings in the source.
  // The row printer, as an answer over rows handed to it, with no database: this is what the unit
  // case compares, so the difference between a convertible string and a thrower is pinned at the
  // line the report prints rather than in the shape of the code that builds it.
  if (process.argv.includes("--describe-rows")) {
    const file = process.argv[process.argv.indexOf("--describe-rows") + 1];
    for (const entry of JSON.parse(fs.readFileSync(file, "utf8"))) {
      console.log(describeOffendingRow(entry.row, entry.column, entry.label));
    }
    return 0;
  }

  if (process.argv.includes("--columns")) {
    console.log(
      JSON.stringify(COLUMNS.map((entry) => ({ ...entry, acceptanceBearing: isAcceptanceBearing(entry.column) }))),
    );
    return 0;
  }

  let failed = 0;
  // A run that could not decide, which is a different code from a run that found rows: see
  // exitCodeFor in objectid-unaddressable-baseline.mjs.
  let residue = 0;

  // The table against the schema it describes, before any database. An entry whose column the schema
  // no longer declares is a row nobody maintains, and it is the one check the table can make about
  // itself: a query cannot tell a renamed column from an empty collection, so this reads the schema
  // and stops rather than printing "no rows" over a column that is not there.
  const declared = schemaColumns();
  const stale = COLUMNS.filter((entry) => !declared.has(`${entry.collection}.${entry.column}`));
  if (stale.length > 0) {
    for (const { collection, column } of stale) {
      console.error(`${collection}.${column}: prisma/schema.prisma declares no @db.ObjectId column of that name, so this entry measures nothing - drop it or fix the name.`);
    }
    console.error(`${stale.length} of ${COLUMNS.length} entries no longer match the schema. Nothing was measured: a table that has drifted from the schema cannot say what it measured.`);
    return 1;
  }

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

    const acceptanceBearing = isAcceptanceBearing(column);
    if (!acceptanceBearing) failed += 1;
    const described = wrong.map((entry) => `${entry.n} ${readable(entry._id)}`).join(", ");
    console.error(`${collection}.${column}: ${total} rows, and ${described} - a read that filters on this column misses every row that is not an objectId, and answers cleanly while doing it.`);
    // The counts above are the finding; the rows are the detail. A read that fails here used to throw
    // out of the finding path and exit 2, whose message says nothing was measured over a run that
    // measured this column - so the column is reported either way and the failed listing is said beside
    // it, with the filter to read the rows by hand.
    try {
      for (const row of await offending(collection, column, label)) {
        console.error(describeOffendingRow(row, column, label));
      }
    } catch (error) {
      const reason = String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error);
      console.error(`  the rows could not be listed (${reason.slice(0, 200)}); read them by hand with this filter: ${column}`);
    }
    const wrongTotal = wrong.reduce((sum, entry) => sum + Number(entry.n ?? 0), 0);
    if (wrongTotal > SAMPLE) console.error(`  ... and ${wrongTotal - SAMPLE} more.`);
    // The type count says "string" for a convertible row and for a thrower alike, so the count of
    // throwers is its own read. A column with none says so, because silence there reads as "not
    // checked", and this line is the difference between a repair list and a rewrite list.
    try {
      const unparsable = await unparsableStrings(collection, column);
      console.error(
        unparsable === 0
          ? "  every one of them is a valid 24-hex literal: a reader that builds an ObjectId from it finds the row, so these are convertible."
          : `  ${unparsable} of them is not a valid 24-hex literal: a reader that builds an ObjectId from it throws instead of missing the row.`,
      );
    } catch (error) {
      const reason = String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error);
      console.error(`  how many of them the driver can parse was not measured (${reason.slice(0, 200)}); each row above carries its own verdict.`);
    }
    if (acceptanceBearing) {
      // One entry per row id, compared one directionally against the same file the migration uses:
      // a row that is recorded is accepted and says so, a row that is not is residue, not a finding.
      // A read or a baseline that fails here is residue too. Both are 2 rather than 1 because neither
      // is a statement about the columns: an unrecorded row means the baseline no longer describes
      // this database, and a comparison that could not run means nothing was decided - while a 1
      // says "rows to repair", which a person can act on. The count above is unaffected either way;
      // it was already printed, and the code is chosen once at the end from both counts.
      try {
        const outcome = verdict({ rows: await idRows(collection, label), baseline: readBaseline() });
        for (const line of verdictLines(outcome, DEFAULT_BASELINE)) console.error(`  ${line}`);
        // 2, not a finding: this row is unaddressable and the baseline does not record it, so the
        // run cannot say which rows are accepted - that is a different answer from a column holding
        // strings a person can repair, and it is the code the comparison itself returns.
        if (outcome.code === 2) residue += 1;
      } catch (error) {
        const reason = String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error);
        console.error(`  the rows could not be compared with ${DEFAULT_BASELINE} (${reason.slice(0, 200)}); read them by hand with this filter: ${column}`);
        residue += 1;
      }
    }
  }

  // Both counts are printed whatever the code, and the code is decided once: a person reading an
  // exit 2 must still see the columns it found, and a person reading an exit 1 must not be told the
  // run was clean about the baseline.
  if (residue > 0) {
    console.error(`This database holds residue the baseline ${DEFAULT_BASELINE} does not account for (${residue} of the ${COLUMNS.length} columns), so the run cannot say which unaddressable rows are accepted. Record the row with its reason, or fix it, and run again.`);
  }
  if (failed === 0 && residue === 0) {
    console.log(`Every column in this table holds ObjectIds, apart from the rows recorded in ${DEFAULT_BASELINE}, so no read that filters on one is missing a row.`);
    return exitCodeFor({ findings: failed, residue });
  }
  if (failed > 0) {
    console.error(`${failed} of ${COLUMNS.length} columns hold rows that are not ObjectIds and are not accepted in ${DEFAULT_BASELINE}. Each row is either scratch data to delete or a write path this app does not have.`);
  }
  return exitCodeFor({ findings: failed, residue });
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

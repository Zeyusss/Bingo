// Rewrites the ObjectId columns that hold a plain string.
//
//   DATABASE_URL='mongodb://...' node scripts/migrate-string-objectids.mjs            # report only
//   DATABASE_URL='mongodb://...' node scripts/migrate-string-objectids.mjs --apply    # write
//   DATABASE_URL='mongodb://...' node scripts/migrate-string-objectids.mjs --revert   # put them back
//
// Why these rows exist: Prisma converts a 24-hex string to an ObjectId on write and refuses
// anything else with P2023, so no writer in this tree can store a string in one of these columns.
// A string that is there anyway was written outside the app - a hand-seeded demo row, a restore, a
// one-off script. check-objectid-columns.mjs finds them; this makes them agree with the schema.
//
// Why converting is the fix rather than teaching the reads to accept both: a read that filters on
// the column carries an ObjectId, Mongo compares types as well as values, and the read answers
// cleanly while missing the row. Every reader would have to be taught the two-type match, and each
// one is a place to get it wrong. The stored value is the thing that disagrees; make it agree.
//
// What is NOT converted:
//  - a row whose referenced document does not exist. Turning a dangling string into a well-typed
//    reference to nothing would make it look correct, which is worse than a value that is
//    obviously wrong - and it is the orphan question, not this one.
//  - a row whose own _id is not a 24-hex ObjectId. It cannot be addressed as an ObjectId, so it is
//    reported separately and left alone; that is the same hand-seeded population, one level up.
//
// Reversible: before any write, the original value is recorded in `objectid_migration_backups`
// under a deterministic _id (`collection:column:rowId`), so a re-run that finds a backup already
// there treats it as recorded rather than writing a second one. `--revert` puts every recorded
// value back, but only where the column still holds the value this migration wrote - a column
// re-pointed since is reported as skipped rather than silently overwritten. The backups are kept
// and marked reverted: an undo whose record depends on a file somebody saved is not an undo.
//
// Both reads page to exhaustion. A $limit with no cursor loop reads the first page and calls it a
// population, which is how a report ends up describing a table it never finished reading.
//
// Exit codes, because report mode used to return 0 whatever it found:
//   0  clean - nothing to convert, and no unaddressable row outside the baseline
//   1  a failure - an apply that could not write, or a baseline that cannot be read
//   2  residue - an unaddressable row that scripts/objectid-unaddressable.baseline.json does not
//      record. The rows are printed above it. Exit 2 rather than non-zero-on-any because one
//      unaddressable row is kept on purpose (see that file's note), and a rule that reds on it
//      would be switched off within a week; the baseline is what makes the rule survivable.
import { PrismaClient } from "@prisma/client";
import { DEFAULT_BASELINE, isAddressableId, readBaseline, rowsFrom, verdict, verdictLines } from "./objectid-unaddressable-baseline.mjs";

const prisma = new PrismaClient();

/** The columns that carry an ObjectId, and the field a person recognises the row by. */
// The same nine columns check-objectid-columns.mjs reported when this was written, because a report a
// person cannot act on is half a tool: the guard was widened to the case's other references and the
// two collections' own `_id` on 20 December, and a string in any of them is the same invisible-row
// problem one level down. The guard now also reports five columns that are not order or case
// references - reviewReports.reviewId, BlogComment.blogId, BlogLike.blogId, BlogCommentReport.commentId
// and notifications.receiverId - and they are deliberately not here: none of them is on a refusal
// path, so a string there costs a comment list, a like or a notification list rather than a guard, and
// a conversion on live data of that kind is a person's call rather than a step to run before a
// deploy. The set this script converts stays the order and case references and the two `_id`.
//
// The two `_id` entries carry no owner on purpose - a row whose own id is a string cannot be
// addressed as an ObjectId, so it is reported as unaddressable and left to a person, which is what
// the guard's own header says about that column.
//
// A null owner is safe only because those two entries never reach the owner lookup: `ownerExists`
// reads the owner's collection and builds its skip sentence with `owner.slice(0, -1)`, so a null
// there throws rather than reporting. A tenth entry with a null owner, or a reference column that
// can arrive without an owner, would crash the run instead of listing the row - give it an owner
// collection, or teach the lookup the null before adding it.
const COLUMNS = [
  { collection: "order_events", column: "orderId", label: "kind", owner: "orders" },
  { collection: "order_cases", column: "orderId", label: "status", owner: "orders" },
  { collection: "orders", column: "userId", label: "orderNumber", owner: "users" },
  { collection: "orders", column: "shopId", label: "orderNumber", owner: "shops" },
  // The case's own references. A string in any of these makes the case invisible to the reads that
  // join it to its buyer, its shop or its help request.
  { collection: "order_cases", column: "userId", label: "status", owner: "users" },
  { collection: "order_cases", column: "shopId", label: "status", owner: "shops" },
  { collection: "order_cases", column: "helpRequestId", label: "status", owner: "help_requests" },
  // The row's own id: reported, never converted.
  { collection: "orders", column: "_id", label: "orderNumber", owner: null },
  { collection: "order_cases", column: "_id", label: "status", owner: null },
];

const BACKUPS = "objectid_migration_backups";
const HEX_24 = /^[0-9a-fA-F]{24}$/;
const BATCH = 1000;

const raw = (command) => prisma.$runCommandRaw(command);

const firstBatch = (answer) => answer?.cursor?.firstBatch ?? [];

/** The value as a person reads it: Extended JSON puts the shape of the reply where the id belongs. */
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
 * Every row of a collection, read in `_id` order, a batch at a time.
 *
 * Paged on `_id` rather than with `getMore`, and that is a measured choice rather than a style one.
 * A `getMore` issued through `$runCommandRaw` cannot reach the cursor the previous command opened -
 * the engine pools connections, so it lands on another one - and on a real replica set it answers
 * `CursorNotFound` outright. The id it is given is not the id either: the driver hands back a
 * JavaScript number, a cursor id is a 64-bit value, and the number is past `Number.MAX_SAFE_INTEGER`
 * before it is used, so it is lossy before it is wrong. Paging on the last `_id` read needs neither
 * a cursor nor a conversion, and its termination is provable: the loop ends on a batch shorter than
 * `BATCH`, so a skipped batch cannot be silent and a repeated one cannot loop forever.
 *
 * `scripts/check-email-case-duplicates.mjs` reads its collections the same way for the same reason.
 */
const pageAll = async (collection, filter = {}, projection) => {
  const rows = [];
  let last = null;
  for (;;) {
    const page = last === null ? filter : { $and: [filter, { _id: { $gt: last } }] };
    const answer = await raw({
      find: collection,
      filter: page,
      sort: { _id: 1 },
      batchSize: BATCH,
      ...(projection ? { projection } : {}),
    });
    const batch = firstBatch(answer);
    rows.push(...batch);
    if (batch.length < BATCH) return rows;
    // The raw `_id` as the server sent it, handed back unchanged: Mongo's ordering across types is
    // total, so a string id and an ObjectId id compare in the same order the sort used.
    last = batch[batch.length - 1]._id;
  }
};

// `$exists` is not decoration: a row with no value in the column at all satisfies
// `$not: { $type: "objectId" }`, so without it the report counts absent columns as strings - and
// the count is the number a person reads before typing --apply.
const offending = (collection, column, label) =>
  pageAll(
    collection,
    { [column]: { $exists: true, $not: { $type: "objectId" } } },
    { [column]: 1, [label]: 1 },
  );

const ownerExists = async (owner, hex) => {
  const answer = await raw({ find: owner, filter: { _id: { $oid: hex } }, projection: { _id: 1 }, limit: 1 });
  return firstBatch(answer).length > 0;
};

const report = async () => {
  const plan = [];
  const unaddressable = [];
  for (const { collection, column, label, owner } of COLUMNS) {
    for (const row of await offending(collection, column, label)) {
      const rowId = readable(row._id);
      const value = row[column];
      const hex = typeof value === "string" ? value : "";
      const entry = {
        collection,
        column,
        rowId,
        label: readable(row[label]),
        original: hex || readable(value),
      };
      // A row whose own _id is not a 24-hex ObjectId cannot be addressed by an ObjectId at all,
      // so it is not a conversion this script can make. Listed separately: the report has to show
      // it before somebody runs --apply and hits it as a failure.
      // The test is the reply's shape rather than the text: a string _id of 24 hex characters cannot
      // be addressed by `{ _id: { $oid } }` any more than "not-a-hex-row-id" can, and testing the
      // text alone sent that row into the convert plan, where the write matched 0 rows and the run
      // failed with a message about the column.
      if (!isAddressableId(row._id)) {
        unaddressable.push({ ...entry, reason: "its own _id is not an ObjectId, so it cannot be addressed by one" });
        continue;
      }
      if (!HEX_24.test(hex)) {
        plan.push({ ...entry, action: `skip: ${column} is not a 24-hex string` });
        continue;
      }
      plan.push({
        ...entry,
        action: (await ownerExists(owner, hex))
          ? "convert"
          : `skip: no such ${owner.slice(0, -1)} for ${hex}`,
      });
    }
  }
  return { plan, unaddressable };
};

const print = ({ plan, unaddressable }) => {
  if (plan.length === 0 && unaddressable.length === 0) {
    console.log("Every ObjectId column holds ObjectIds. Nothing to migrate.");
    return;
  }
  for (const entry of plan) {
    console.log(`${entry.collection}.${entry.column} _id ${entry.rowId} (${entry.label}) ${entry.original}: ${entry.action}`);
  }
  const converting = plan.filter((entry) => entry.action === "convert").length;
  console.log(`${plan.length} row(s) hold a string; ${converting} can be converted and ${plan.length - converting} are left alone.`);
  if (unaddressable.length > 0) {
    console.log("");
    console.log(`${unaddressable.length} row(s) cannot be addressed by this script and were not touched:`);
    for (const entry of unaddressable) {
      console.log(`  ${entry.collection}.${entry.column} _id ${entry.rowId} (${entry.label}) ${entry.original}: ${entry.reason}`);
    }
  }
};

const backupId = (entry) => `${entry.collection}:${entry.column}:${entry.rowId}`;

const apply = async ({ plan }) => {
  const todo = plan.filter((entry) => entry.action === "convert");
  if (todo.length === 0) {
    console.log("Nothing to convert.");
    return 0;
  }
  let failed = 0;
  for (const entry of todo) {
    // The backup lands first, and a failure to record it stops that row: an undo that depends on
    // remembering what was there is not an undo. The _id is deterministic, so a re-run after a
    // failed update treats the existing backup as already recorded instead of writing a second.
    // A duplicate key is not an exception here: `insert` answers ok:1 and puts the failure in
    // writeErrors, so a catch alone never sees it. That distinction is why the first draft of this
    // branch was dead code a green suite could not tell from a live one.
    let inserted;
    try {
      inserted = await raw({
        insert: BACKUPS,
        documents: [
          {
            _id: backupId(entry),
            collection: entry.collection,
            column: entry.column,
            rowId: { $oid: entry.rowId },
            originalValue: entry.original,
            appliedAt: { $date: new Date().toISOString() },
            revertedAt: null,
          },
        ],
      });
    } catch (error) {
      if (!String(error?.message ?? error).includes("E11000")) {
        failed += 1;
        console.error(`${entry.collection} ${entry.rowId}: could not record the original value, so nothing was converted: ${error?.message ?? error}`);
        continue;
      }
      inserted = { writeErrors: [{ code: 11000 }] };
    }
    // The backup is already there from an earlier cycle, and that earlier cycle may have been
    // reverted. Re-arm it in the same breath as converting again: a deterministic _id plus a
    // revert that stamps the record as undone is an undo that reports success while doing nothing
    // on the next pass.
    //
    // What `revertedAt` means here is "the latest apply has not been undone yet", not "this row has
    // never been undone". That is the only reading an undo needs, and it is the reading the
    // revert's find filter already uses.
    //
    // The duplicate can only be this row's own backup: this is the only insert in the script. Add
    // a second one and check which collection it writes before trusting this.
    const codes = (inserted?.writeErrors ?? []).map((error) => Number(error?.code ?? error?.err?.code));
    if (codes.includes(11000)) {
      await raw({
        update: BACKUPS,
        updates: [
          {
            q: { _id: backupId(entry) },
            u: { $set: { revertedAt: null, appliedAt: { $date: new Date().toISOString() } } },
            multi: false,
          },
        ],
      });
    } else if (codes.length > 0) {
      // Every other insert failure stops this row. The comment above says a failure to record the
      // original value stops the conversion, and that has to be true of the reply shape as well as
      // the throwing one: if `insert` can answer ok:1 with writeErrors for a duplicate, it answers
      // the same way for an unauthorized write on a collection a restricted deploy role cannot
      // touch - which is the situation this script runs in and the one nobody tests. Continuing
      // here converts a row with no undo record, and --revert then says there is nothing to undo
      // over converted data.
      failed += 1;
      console.error(
        `${entry.collection} ${entry.rowId}: could not record the original value (write error ${codes.join(",")}), so nothing was converted.`,
      );
      continue;
    }
    const answer = await raw({
      update: entry.collection,
      updates: [
        {
          q: { _id: { $oid: entry.rowId } },
          // The update pipeline, so the value is converted by the server in the same write that
          // matches it - a read, a conversion in this process and a write is three steps that can
          // land on a row that moved.
          u: [{ $set: { [entry.column]: { $toObjectId: `$${entry.column}` } } }],
          multi: false,
        },
      ],
    });
    // Two different failures, and the message has to say which. A `$toObjectId` error comes back
    // as writeErrors with no nModified, which reads as 0 - so "matched 0 rows" would tell a person
    // the row was not there when it was there and the conversion is what failed.
    const writeError = Array.isArray(answer?.writeErrors) ? answer.writeErrors[0] : null;
    const changed = Number(answer?.nModified ?? 0);
    if (writeError) {
      failed += 1;
      console.error(
        `${entry.collection} ${entry.rowId}: the row was matched and the conversion failed - ${writeError?.errmsg ?? JSON.stringify(writeError)}. Nothing was converted.`,
      );
    } else if (changed !== 1) {
      failed += 1;
      console.error(`${entry.collection} ${entry.rowId}: the write matched ${changed} rows, so nothing was converted.`);
    } else {
      console.log(`${entry.collection} ${entry.rowId}: converted ${entry.original}.`);
    }
  }
  return failed;
};

const revert = async () => {
  const backups = await pageAll(BACKUPS, { revertedAt: null });
  if (backups.length === 0) {
    console.log("No applied conversions to revert.");
    return 0;
  }
  // No failure arm here any more: a revert that cannot restore is a skip with a line of output,
  // not a failed run - the row it declined to touch is somebody's decision, not an error.
  const failed = 0;
  for (const backup of backups) {
    const rowId = readable(backup.rowId);
    const column = String(backup.column);
    const original = String(backup.originalValue);
    // Only where the column still holds what this migration wrote. A column re-pointed since is
    // somebody's decision, and putting the stale string back would silently restore the exact
    // state the migration exists to remove - reported as a skip instead.
    const answer = await raw({
      update: String(backup.collection),
      updates: [
        {
          q: { _id: { $oid: rowId }, [column]: { $oid: original } },
          u: { $set: { [column]: original } },
          multi: false,
        },
      ],
    });
    const changed = Number(answer?.nModified ?? 0);
    if (changed !== 1) {
      // Two different facts, and the reader acts differently on each: a row that is gone needs
      // nothing, a row somebody re-pointed is a decision to respect. One sentence for both sends a
      // person looking for a decision that was never made.
      const current = await raw({ find: String(backup.collection), filter: { _id: { $oid: rowId } }, limit: 1 });
      const row = firstBatch(current)[0];
      if (!row) {
        console.log(`${backup.collection} ${rowId}: skipped, the row no longer exists.`);
        continue;
      }
      console.log(
        `${backup.collection} ${rowId}: skipped, ${column} no longer holds the ObjectId this migration wrote (it is now ${readable(row[column])}).`,
      );
      continue;
    }
    await raw({
      update: BACKUPS,
      updates: [
        {
          q: { _id: backup._id },
          u: { $set: { revertedAt: { $date: new Date().toISOString() } } },
          multi: false,
        },
      ],
    });
    console.log(`${backup.collection} ${rowId}: restored ${original}.`);
  }
  return failed;
};

const main = async () => {
  const mode = process.argv.includes("--apply")
    ? "apply"
    : process.argv.includes("--revert")
      ? "revert"
      : "report";

  if (mode === "revert") {
    const failed = await revert();
    return failed === 0 ? 0 : 1;
  }

  const found = await report();
  print(found);
  // The residue verdict is computed in both modes: --apply does not touch an unaddressable row, so a
  // run that converts everything it can and leaves an unrecorded one is not a clean run either.
  const baselineAt = process.argv.indexOf("--baseline");
  const baselineFile = baselineAt >= 0 && process.argv[baselineAt + 1] ? process.argv[baselineAt + 1] : DEFAULT_BASELINE;
  let residue;
  try {
    residue = verdict({ rows: rowsFrom(found.unaddressable), baseline: readBaseline(baselineFile) });
  } catch (error) {
    console.error(`the unaddressable baseline could not be read, so the residue is unmeasured: ${error?.message ?? error}`);
    return 1;
  }
  for (const line of verdictLines(residue, baselineFile)) console.log(line);
  if (mode === "report") {
    if (found.plan.some((entry) => entry.action === "convert")) {
      console.log("Report only: nothing was written. Re-run with --apply to convert the rows above.");
    }
    return residue.code;
  }
  const failed = await apply(found);
  return failed === 0 ? residue.code : 1;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    // `process.exitCode` rather than `process.exit`, and that is a measured change: a pipe's writes
    // are asynchronous, so exiting here truncates the report. A 1001-row report read through a pipe
    // came out as 656 lines with no count line at all, while the same run to a terminal printed every
    // line - the report is what a person acts on, and a truncated one reads as a shorter population.
    process.exitCode = code;
  })
  .catch(async (error) => {
    console.error(error?.message ?? error);
    await prisma.$disconnect();
    process.exitCode = 1;
  });

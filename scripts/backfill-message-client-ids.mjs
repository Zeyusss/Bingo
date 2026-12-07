// Row 383: give every message written before clientMessageId a stable one.
//
// ORDER OF OPERATIONS - this one is not the usual "db push first". Draining the
// old instances comes first:
//
//   1. stop writes, or drain every old instance (DEPLOY.md 3a)
//   2. npx prisma generate           # a fresh checkout has no client; the image's build has one
//   3. node scripts/backfill-message-client-ids.mjs
//   4. npx prisma db push            # this is what builds the index
//   5. start the new instances
//
// Why the drain comes first: the new unique index is
// [conversationId, clientMessageId], Prisma cannot make it sparse
// (prisma/prisma#3419), and MongoDB indexes a missing field as null. An old
// instance sends no clientMessageId, so it writes a document with no such
// field. The first one per conversation succeeds; the second one in the same
// conversation is refused with a duplicate key error, and that instance tells
// its sender the message could not be saved. The window is the length of the
// rolling deploy, not seconds. It is a refused send, not a corrupted row.
//
// If the index build itself fails on duplicate keys, the push stops loudly, and
// the message this script prints for that case names the collection, because a
// generic Prisma push failure takes an hour to interpret.
//
// The value is derived from the row's own id, so running this twice changes
// nothing and a half-finished run can be repeated. A run that stops between two
// batches leaves the earlier ones written and the "N so far" lines as the only
// record of where it got to; that is the whole of the partial state.
//
//   node scripts/backfill-message-client-ids.mjs
//
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const BATCH = 500;
const COLLECTION = "message";

const isDuplicateKey = (error) =>
  error?.code === "P2002" || String(error?.code) === "11000";

// `clientMessageId` is `String @default(uuid())` in prisma/schema.prisma -
// required - and Prisma offers `isSet` only on optional fields. So the filter
// this script used to send, `{ clientMessageId: { isSet: false } }`, is not a
// query Prisma will build: it throws PrismaClientValidationError "Unknown
// argument `isSet`" before the first batch is read. That is why this script had
// never been able to run at all, which the review at #794 found and nothing in
// the suite could: scripts/ is not covered by a test.
//
// A required field can still be absent from a document written before it
// existed, and a raw command is the only place that can ask for "absent". This
// repository already worked that out once, for `orders.isDeleted`, and recorded
// it with the reason in scripts/backfill-refund-owed.js:52-62 - copy that
// pattern rather than inventing a second spelling for the same question.
const MISSING_CLIENT_ID = { clientMessageId: { $exists: false } };

// The ids of one batch of rows with no clientMessageId. Order does not matter:
// the value written is derived from the row's own id. `batchSize` is asked for
// explicitly because Mongo caps a find's first batch at 101 documents otherwise,
// and the loop below comes back for the next batch by asking again rather than
// by paging a cursor, so the first batch's size never bounds the work.
const batchOfMissingIds = async (limit) => {
  const answer = await prisma.$runCommandRaw({
    find: COLLECTION,
    filter: MISSING_CLIENT_ID,
    projection: { _id: 1 },
    limit,
    batchSize: limit,
  });
  const batch = answer?.cursor?.firstBatch;
  // A malformed answer read as "no rows" would report a clean run over a
  // collection nothing had looked at, so it throws instead.
  if (!Array.isArray(batch)) {
    throw new Error(`the database answered with ${JSON.stringify(answer)} rather than a batch of rows`);
  }
  return batch.map((document) => document?._id?.$oid).filter((id) => typeof id === "string");
};

// Give one row its id, but only while it still has none. The filter and the
// write go in one command, so a row that received a real `clientMessageId`
// between the batch read and this update is left alone instead of being
// overwritten with `legacy-<id>`: that overwrite would take away the id its
// client is about to retry with, the retry would find no row carrying it and
// store a second message, and the unique index cannot stop that because the two
// ids differ. Nothing after the run would report it either - the row has a value
// by then, so the count below reads zero and the script exits clean.
// scripts/backfill-refund-owed.js:178-190 carries the same guard for the same
// reason: "without this a refund settled between the read and this write would
// be priced again afterwards".
//
// The `update` command answers with counts, not the row it wrote, so there is
// nothing here for Prisma to deserialize - a row still storing a body that is
// not text cannot fail this write.
const writeClientId = async (id) => {
  const answer = await prisma.$runCommandRaw({
    update: COLLECTION,
    updates: [
      {
        q: { _id: { $oid: id }, ...MISSING_CLIENT_ID },
        u: { $set: { clientMessageId: `legacy-${id}` } },
        multi: false,
      },
    ],
  });
  // The `update` command reports a refused write in `writeErrors` rather than
  // failing the call, so a duplicate key would otherwise read as "nothing to do"
  // here and the row would be handed back by the next batch, forever. The code is
  // carried onto the error so the caller's duplicate-key message still fires.
  const refused = answer?.writeErrors?.[0];
  if (refused) {
    const error = new Error(`the write was refused: ${JSON.stringify(refused)}`);
    error.code = refused.code;
    throw error;
  }
  const modified = Number(answer?.nModified);
  // Same rule as the count below: an answer that does not carry a number is a
  // failed write, not a skipped row.
  if (!Number.isFinite(modified)) {
    throw new Error(`the database answered with ${JSON.stringify(answer)} rather than a count`);
  }
  return modified > 0;
};

const main = async () => {
  let updated = 0;
  let taken = 0;
  for (;;) {
    const ids = await batchOfMissingIds(BATCH);
    if (ids.length === 0) break;
    const before = updated;
    const skippedBefore = taken;
    for (const id of ids) {
      let written;
      try {
        written = await writeClientId(id);
      } catch (error) {
        if (isDuplicateKey(error)) {
          console.error(
            `backfill-message-client-ids: the "${COLLECTION}" collection already has a unique index on [conversationId, clientMessageId] and two rows in one conversation share a clientMessageId (row ${id}). ` +
              "That is duplicate clientMessageId data, not a connection problem: find the pairs with " +
              `db.${COLLECTION}.aggregate([{ $group: { _id: { c: "$conversationId", m: "$clientMessageId" }, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }]) ` +
              "and delete the duplicates before running this again.",
          );
        }
        throw error;
      }
      if (written) updated += 1;
      else taken += 1;
    }
    // A batch where nothing could be written is a loop that would never end: the
    // same rows would come back for the same reason. Stop and say so instead.
    if (updated === before && taken === skippedBefore) {
      throw new Error(
        `${ids.length} rows still have no clientMessageId and none of them could be given one - something is refusing every write (a unique index on [conversationId, clientMessageId] is the usual cause)`,
      );
    }
    console.log(`backfill-message-client-ids: ${updated} so far`);
  }

  // A row written by an old instance while this ran has no clientMessageId, and
  // a non-sparse unique index treats every such row in one conversation as the
  // same value. Refuse to hand back a clean exit code while one exists.
  const counted = await prisma.$runCommandRaw({ count: COLLECTION, query: MISSING_CLIENT_ID });
  const remaining = Number(counted?.n);
  if (!Number.isFinite(remaining)) {
    throw new Error(`the database answered with ${JSON.stringify(counted)} rather than a count`);
  }
  if (remaining > 0) {
    console.error(
      `backfill-message-client-ids: ${remaining} rows in the "${COLLECTION}" collection still have no clientMessageId - something is still writing to it. ` +
        "Stop the old instances (DEPLOY.md 3a) and run this again before `prisma db push`: a non-sparse unique index on [conversationId, clientMessageId] treats a missing field as null, so the second such row in one conversation fails the index build.",
    );
    process.exitCode = 1;
    return;
  }

  if (taken > 0) {
    console.log(
      `backfill-message-client-ids: ${taken} ${taken === 1 ? "row was" : "rows were"} given a clientMessageId by something else while this ran, and ${taken === 1 ? "was" : "were"} left as ${taken === 1 ? "it was" : "they were"}`,
    );
  }
  console.log(
    `backfill-message-client-ids: done, ${updated} messages given a clientMessageId; the index on [conversationId, clientMessageId] will build`,
  );
};

main()
  .catch((error) => {
    console.error("backfill-message-client-ids failed:", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

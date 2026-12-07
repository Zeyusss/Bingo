// Row 383: give every message written before clientMessageId a stable one.
//
// ORDER OF OPERATIONS - this one is not the usual "db push first". Draining the
// old instances comes first:
//
//   1. stop writes, or drain every old instance (DEPLOY.md 3a)
//   2. node scripts/backfill-message-client-ids.mjs
//   3. npx prisma db push            # this is what builds the index
//   4. start the new instances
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
// nothing and a half-finished run can be repeated.
//
//   node scripts/backfill-message-client-ids.mjs
//
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const BATCH = 500;
const COLLECTION = "message";

const isDuplicateKey = (error) =>
  error?.code === "P2002" || error?.code === "11000";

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

const main = async () => {
  let updated = 0;
  for (;;) {
    const ids = await batchOfMissingIds(BATCH);
    if (ids.length === 0) break;
    for (const id of ids) {
      try {
        await prisma.message.update({
          where: { id },
          data: { clientMessageId: `legacy-${id}` },
        });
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
      updated += 1;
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

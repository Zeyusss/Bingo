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

const main = async () => {
  let updated = 0;
  for (;;) {
    const rows = await prisma.message.findMany({
      where: { clientMessageId: { isSet: false } },
      select: { id: true },
      take: BATCH,
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      try {
        await prisma.message.update({
          where: { id: row.id },
          data: { clientMessageId: `legacy-${row.id}` },
        });
      } catch (error) {
        if (isDuplicateKey(error)) {
          console.error(
            `backfill-message-client-ids: the "${COLLECTION}" collection already has a unique index on [conversationId, clientMessageId] and two rows in one conversation share a clientMessageId (row ${row.id}). ` +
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
  const remaining = await prisma.message.count({
    where: { clientMessageId: { isSet: false } },
  });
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

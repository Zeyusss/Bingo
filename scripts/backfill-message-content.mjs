// Row 119, the durable half: repair the message rows whose stored body is not
// text, so the reads no longer have to work around them.
//
// `message.content` is String? in prisma/schema.prisma, and nothing enforces it:
// MongoDB stores what it is given. Both writers refuse a body that is not a
// string - the socket's checkMessageShape answers message_not_text, the Kafka
// consumer's isValidMessage drops it as malformed - so a row like this arrives
// from a raw write, or from before either check existed. Prisma cannot read it
// back: the engine deserializes `content` as a String and throws P2023 on
// anything else, which took the whole inbox down with one row (row 119).
//
// What this does to a row it finds: moves the stored value, unchanged, to
// `contentNonText` and sets `content` to null. The body is not deleted - nobody
// can read it as text, but whoever looks at the row afterwards can see what was
// there - and the row keeps its id, its sender, its time and its place in the
// thread. The inbox shows it as "This message can't be shown", which is what
// the open thread says for it.
//
//   node scripts/backfill-message-content.mjs            # dry run
//   node scripts/backfill-message-content.mjs --apply    # writes
//
// Dry run by default: it prints the database, the number of rows it found and
// the first few by id, and writes nothing. Running it twice is safe: the second
// run finds nothing. BACK UP THE DATABASE BEFORE --apply.
//
// Run this BEFORE scripts/create-message-content-validator.mjs. The validator
// refuses writes that would store a non-string body, and it is installed only
// over a collection this has cleaned; installing it first would leave these rows
// exempt from updates under a strict level, which is a worse state than either.
//
// Raw Mongo is used because Prisma cannot express this filter: a where on
// `content` would be typed as a string, and reading the rows to check them in
// Node is the read that throws.
import { PrismaClient } from "@prisma/client";
import { databaseName } from "./lib/db-name.mjs";

const apply = process.argv.includes("--apply");
const COLLECTION = "message";

// Present, not null, not a string. `$ne: null` also excludes a missing field,
// which is a message with no body and not this problem.
const NON_TEXT = { content: { $ne: null, $not: { $type: "string" } } };

const prisma = new PrismaClient();

const main = async () => {
  console.log(`database: ${await databaseName(prisma)}`);
  console.log(`collection: ${COLLECTION}`);

  const counted = await prisma.$runCommandRaw({ count: COLLECTION, query: NON_TEXT });
  const found = Number(counted?.n ?? 0);
  console.log(`${found} row(s) store a content that is not text.`);

  if (found > 0) {
    const sample = await prisma.$runCommandRaw({
      find: COLLECTION,
      filter: NON_TEXT,
      projection: { content: 1, conversationId: 1, senderType: 1, createdAt: 1 },
      limit: 25,
    });
    for (const row of sample?.cursor?.firstBatch ?? []) {
      const id = row?._id?.$oid ?? row?._id;
      const kind = Array.isArray(row?.content) ? "array" : typeof row?.content;
      console.log(`  message ${id} (conversation ${row?.conversationId?.$oid ?? row?.conversationId}): content is ${kind}`);
    }
    if (found > 25) console.log(`  ... and ${found - 25} more`);
  }

  if (!apply) {
    console.log("dry run: nothing written. Re-run with --apply to move those bodies to contentNonText and set content to null.");
    return 0;
  }

  if (found === 0) {
    console.log("nothing to repair.");
    return 0;
  }

  console.log("--apply: writing. Make sure the database is backed up.");
  const result = await prisma.$runCommandRaw({
    update: COLLECTION,
    updates: [
      {
        q: NON_TEXT,
        u: [{ $set: { contentNonText: "$content", content: null } }],
        multi: true,
      },
    ],
  });
  console.log(`updated ${Number(result?.nModified ?? 0)} row(s).`);

  // The reply saying it wrote is not the same as the rows being clean.
  const remaining = await prisma.$runCommandRaw({ count: COLLECTION, query: NON_TEXT });
  const left = Number(remaining?.n ?? 0);
  if (left > 0) {
    console.error(
      `${left} row(s) still store a content that is not text - something wrote to the collection while this ran, or the update did not match. ` +
        "Stop the writers, run this again, and only then install the validator.",
    );
    return 1;
  }
  console.log("done: no message row stores a content that is not text. Install the validator next.");
  return 0;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error("backfill-message-content failed:", error?.message ?? error);
    await prisma.$disconnect();
    process.exit(1);
  });

// Row 383: give every message written before clientMessageId a stable one.
//
// Run this BEFORE `prisma db push`. The new unique index is
// [conversationId, clientMessageId], and Mongo treats a missing field as the
// same value in every document: on a database with history, the second message
// of any conversation collides and the index build fails, which stops the
// deploy. The value is derived from the row's own id, so running this twice
// changes nothing and a half-finished run can be repeated.
//
//   node scripts/backfill-message-client-ids.mjs
//
// Then deploy, which is what builds the index.
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const BATCH = 500;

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
      await prisma.message.update({
        where: { id: row.id },
        data: { clientMessageId: `legacy-${row.id}` },
      });
      updated += 1;
    }
    console.log(`backfill-message-client-ids: ${updated} so far`);
  }
  console.log(`backfill-message-client-ids: done, ${updated} messages given a clientMessageId`);
};

main()
  .catch((error) => {
    console.error("backfill-message-client-ids failed:", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

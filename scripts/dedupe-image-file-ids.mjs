// Merges image rows that share one file_id, the step before the unique index on
// images.file_id (prisma db push fails while duplicates exist).
//
//   node scripts/dedupe-image-file-ids.mjs            # dry run: counts and ids, writes nothing
//   node scripts/dedupe-image-file-ids.mjs --apply    # merges the safe groups
//
// Safe group = one file of one owner on at most one product (see
// scripts/lib/image-dedupe-plan.js). Conflicts (a file under two shops, or on two
// products) are only listed: a person decides who owns the file. No ImageKit file
// is touched, only rows. --apply writes every row it deletes to
// dedupe-image-file-ids.<ISO time>.json first, so a merge can be undone by hand.
//
// Dry run by default. Do not run --apply against a real database without a
// backup and a look at the dry-run output. Running it twice is safe.

import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const require = createRequire(import.meta.url);
const { planImageDedupe } = require("./lib/image-dedupe-plan.js");
const { assertTestDatabase } = require("../tests/support/test-database.js");
// This script deletes image rows by id: it may only run against a test database.
assertTestDatabase(process.env.DATABASE_URL, "scripts/dedupe-image-file-ids.mjs");
const apply = process.argv.includes("--apply");
const prisma = new PrismaClient();

try {
  // Every column, not a chosen few: the backup is what a merge is undone from,
  // and a row restored without its url, position or timestamps is not the row.
  const raw = await prisma.images.findMany({
    include: {
      products: { select: { shopId: true } },
      shopAvatars: { select: { id: true } },
      userAvatars: { select: { id: true } },
    },
  });
  const rows = raw.map((r) => ({
    id: r.id, file_id: r.file_id, shopId: r.shopId, userId: r.userId, productsId: r.productsId,
    productShopId: r.products?.shopId ?? null,
    shopAvatarOf: r.shopAvatars.map((s) => s.id),
    userAvatarOf: r.userAvatars.map((u) => u.id),
  }));
  const plan = planImageDedupe(rows);
  const rowsToDelete = plan.merges.reduce((n, m) => n + m.deleteRowIds.length, 0);

  console.log(`image rows: ${plan.totalRows}`);
  console.log(`files with one row (fine): ${plan.uniqueFiles}`);
  console.log(`files with duplicate rows, safe to merge: ${plan.merges.length} (rows to delete: ${rowsToDelete}, avatars to repoint: ${plan.merges.reduce((n, m) => n + m.repoint.length, 0)})`);
  console.log(`files with duplicate rows, CONFLICT (left alone, need a decision): ${plan.conflicts.length}`);
  for (const m of plan.merges) console.log(`  merge ${m.fileId}: keep ${m.keepRowId}, delete ${m.deleteRowIds.join(",")}`);
  for (const c of plan.conflicts) console.log(`  conflict ${c.fileId} (${c.reason}): rows ${c.rowIds.join(",")}`);

  if (!apply) {
    console.log("\nDry run: nothing written. Pass --apply to merge the safe groups.");
  } else if (plan.merges.length === 0) {
    console.log("\nNothing to merge.");
  } else {
    // Relations are derived; the scalar columns are the row.
    const rowOf = (r) => {
      const { products, shopAvatars, userAvatars, ...row } = r;
      return row;
    };
    const byId = new Map(raw.map((r) => [r.id, rowOf(r)]));
    const backup = plan.merges.flatMap((m) => m.deleteRowIds.map((id) => byId.get(id)));
    const file = `dedupe-image-file-ids.${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    writeFileSync(file, JSON.stringify({ merges: plan.merges, deletedRows: backup }, null, 2));
    console.log(`\nbackup written: ${file}`);
    for (const m of plan.merges) {
      for (const p of m.repoint) await prisma[p.model].update({ where: { id: p.id }, data: { avatarId: p.toRowId } });
      if (Object.keys(m.fill).length) await prisma.images.update({ where: { id: m.keepRowId }, data: m.fill });
      await prisma.images.deleteMany({ where: { id: { in: m.deleteRowIds } } });
    }
    console.log(`merged ${plan.merges.length} files, deleted ${rowsToDelete} rows.`);
  }
} finally {
  await prisma.$disconnect();
}

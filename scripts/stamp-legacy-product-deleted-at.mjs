// Gives soft-deleted products that have no purge date one.
//
// The product cleanup cron hard-deletes a product when `isDeleted` is true and
// `deletedAt` (the scheduled purge date, not the moment of deletion) has
// passed. Products soft-deleted before `deletedAt` was kept have no date, so
// the cron never sees them: they stay hidden but never go away.
//
//   node scripts/stamp-legacy-product-deleted-at.mjs                 # dry run
//   node scripts/stamp-legacy-product-deleted-at.mjs --days 30       # dry run, 30 day window
//   node scripts/stamp-legacy-product-deleted-at.mjs --apply         # writes
//
// With --apply every matching product gets deletedAt = now + N days (default
// 30), so the standard grace period applies and an owner or admin can still
// restore it. Stamping "now" would not be a grace period at all: the cron runs
// every hour and would purge them at the next run. Products that appear in any
// order are left untouched: the cron never hard-deletes those (order history
// keeps them) and a date on them would mean nothing. They are only counted.
//
// The dry run prints the ids. --apply writes the ids it stamped to
// stamp-legacy-product-deleted-at.<ISO time>.json (only when it stamped any),
// so a second run never overwrites the list from the first.
//
// It reads only id and title, so a legacy row missing a required field does not
// stop the run. Run scripts/backfill-product-counters.mjs before relying on
// totalSales / reservedStock; it is safe next to live traffic.
//
// Dry run by default: prints counts and ids, writes nothing. Running it twice is
// safe: stamped products no longer match. Do not run --apply against a real
// database without a backup and a look at the printed ids.

import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { databaseName } from "./lib/db-name.mjs";

const apply = process.argv.includes("--apply");
const daysArg = process.argv.indexOf("--days");
const rawDays = daysArg === -1 ? "30" : process.argv[daysArg + 1];
const days = Number(rawDays);
// A whole number of days, and not a year: a typo like 3000 would schedule the
// purge after everyone has forgotten the product, and "30.5" or "1e3" is not
// what the flag means.
if (!/^[0-9]+$/.test(rawDays ?? "") || days < 1 || days > 365) {
  console.error("--days needs a whole number of days from 1 to 365.");
  process.exit(1);
}

const prisma = new PrismaClient();

// absent is not null on Mongo, and old rows have deletedAt absent
const noDate = { OR: [{ deletedAt: null }, { deletedAt: { isSet: false } }] };
const where = { isDeleted: true, AND: [noDate] };

const rows = await prisma.products.findMany({
  where,
  select: { id: true, title: true, orderItems: { select: { id: true }, take: 1 } },
});
const ordered = rows.filter((r) => r.orderItems.length > 0);
const purgeable = rows.filter((r) => r.orderItems.length === 0);
const purgeAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

console.log(`${rows.length} soft-deleted products have no deletedAt.`);
console.log(`  ${purgeable.length} are in no order: they ${apply ? "get" : "would get"} deletedAt = ${purgeAt.toISOString()} and are purged then unless restored.`);
console.log(`  ${ordered.length} are in an order: left untouched, the cron never purges them.`);

if (!apply) {
  for (const r of purgeable) console.log(`  would stamp ${r.id} ${JSON.stringify(r.title)}`);
  console.log("Dry run. Pass --apply to write.");
} else if (purgeable.length > 0) {
  console.log(`Writing to database: ${await databaseName(prisma)}`);
  // The where re-checks isDeleted, the missing date and "in no order", so a
  // product restored, or ordered, between the read and this write is left alone.
  const result = await prisma.products.updateMany({
    where: { ...where, orderItems: { none: {} }, id: { in: purgeable.map((r) => r.id) } },
    data: { deletedAt: purgeAt },
  });
  console.log(`Stamped ${result.count} of ${purgeable.length} products with deletedAt = ${purgeAt.toISOString()}.`);
  // The undo file lists what was stamped, so it is read back from the rows that
  // actually carry the new date: a product restored or ordered in between is
  // counted out above and must not appear here.
  const stamped = result.count > 0
    ? await prisma.products.findMany({
        where: { id: { in: purgeable.map((r) => r.id) }, deletedAt: purgeAt },
        select: { id: true, title: true },
      })
    : [];
  if (stamped.length > 0) {
    const name = `stamp-legacy-product-deleted-at.${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    writeFileSync(name, JSON.stringify({ days, purgeAt: purgeAt.toISOString(), stamped }, null, 2));
    console.log(`Ids written to ${name} (${stamped.length}).`);
  } else {
    console.log("Nothing was stamped, so no undo file was written.");
  }
} else {
  console.log("Nothing to stamp.");
}
await prisma.$disconnect();

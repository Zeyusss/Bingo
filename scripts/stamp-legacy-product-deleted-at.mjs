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
// order are listed separately: the cron never hard-deletes those (order history
// keeps them), so the date changes nothing for them.
//
// Dry run by default: prints counts and ids, writes nothing. Running it twice is
// safe: stamped products no longer match. Do not run --apply against a real
// database without a backup and a look at the printed ids.

import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const apply = process.argv.includes("--apply");
const daysArg = process.argv.indexOf("--days");
const days = daysArg === -1 ? 30 : Number(process.argv[daysArg + 1]);
if (!Number.isFinite(days) || days < 1) {
  console.error("--days needs a whole number of days, 1 or more.");
  process.exit(1);
}

const prisma = new PrismaClient();

// absent is not null on Mongo, and old rows have deletedAt absent
const noDate = { OR: [{ deletedAt: null }, { deletedAt: { isSet: false } }] };
const where = { isDeleted: true, AND: [noDate] };

const rows = await prisma.products.findMany({
  where,
  select: { id: true, shopId: true, title: true, orderItems: { select: { id: true }, take: 1 } },
});
const ordered = rows.filter((r) => r.orderItems.length > 0);
const purgeable = rows.filter((r) => r.orderItems.length === 0);
const purgeAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

console.log(`${rows.length} soft-deleted products have no deletedAt.`);
console.log(`  ${purgeable.length} are in no order: they would be purged on ${purgeAt.toISOString()} unless restored.`);
console.log(`  ${ordered.length} are in an order: the cron never purges these, they stay soft-deleted.`);

const report = {
  days,
  purgeAt: purgeAt.toISOString(),
  willBePurged: purgeable.map((r) => ({ id: r.id, shopId: r.shopId, title: r.title })),
  keptForOrderHistory: ordered.map((r) => ({ id: r.id, shopId: r.shopId, title: r.title })),
};
writeFileSync("stamp-legacy-product-deleted-at.report.json", JSON.stringify(report, null, 2));
console.log("Ids written to stamp-legacy-product-deleted-at.report.json");

if (apply) {
  // The where re-checks isDeleted and the missing date, so a product restored
  // or deleted properly between the read and this write is left alone.
  const result = await prisma.products.updateMany({
    where: { ...where, id: { in: rows.map((r) => r.id) } },
    data: { deletedAt: purgeAt },
  });
  console.log(`Stamped ${result.count} products with deletedAt = ${purgeAt.toISOString()}.`);
} else {
  console.log("Dry run. Pass --apply to write.");
}
await prisma.$disconnect();

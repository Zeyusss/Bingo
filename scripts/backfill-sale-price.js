#!/usr/bin/env node
// One-time backfill: every product gets a sale_price.
//
// `sale_price` used to be nullable, so a product with no discount had no value
// there. Price sorts ranked it as free, and the price filter had to look at two
// fields. New writes always store one now; this fills in the rows that predate
// that rule by copying the regular price.
//
// Usage:
//   node scripts/backfill-sale-price.js --dry-run   # report only
//   node scripts/backfill-sale-price.js             # write
//
// It also clamps rows whose sale_price is above their regular_price: those came
// from lowering the regular price of a product that had no discount, and
// checkout would charge the higher number.
//
// Safe to run more than once: it only touches rows that break one of the two rules.

const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();
const dryRun = process.argv.includes("--dry-run");

const main = async () => {
  const missing = await prisma.products.findMany({
    where: {
      OR: [{ sale_price: null }, { sale_price: { isSet: false } }],
    },
    select: { id: true, title: true, regular_price: true, sale_price: true },
  });

  console.log(`${missing.length} product(s) with no sale_price${dryRun ? " (dry run)" : ""}`);

  let updated = 0;
  let skipped = 0;

  for (const product of missing) {
    const regular = Number(product.regular_price);
    if (!Number.isFinite(regular) || regular <= 0) {
      // Nothing to copy. A product with no usable regular price cannot be
      // priced, so it is reported and left alone rather than given a zero.
      skipped += 1;
      console.log(`  skip ${product.id} "${product.title}": regular_price is ${product.regular_price}`);
      continue;
    }

    if (!dryRun) {
      await prisma.products.update({
        where: { id: product.id },
        data: { sale_price: regular },
      });
    }
    updated += 1;
    console.log(`  ${dryRun ? "would set" : "set"} ${product.id} "${product.title}": sale_price = ${regular}`);
  }

  const above = await prisma.products.findMany({
    where: { sale_price: { not: null } },
    select: { id: true, title: true, regular_price: true, sale_price: true },
  });

  let clamped = 0;
  for (const product of above) {
    const regular = Number(product.regular_price);
    const sale = Number(product.sale_price);
    if (!Number.isFinite(regular) || !Number.isFinite(sale) || sale <= regular) continue;
    if (!dryRun) {
      await prisma.products.update({
        where: { id: product.id },
        data: { sale_price: regular },
      });
    }
    clamped += 1;
    console.log(`  ${dryRun ? "would clamp" : "clamped"} ${product.id} "${product.title}": ${sale} -> ${regular}`);
  }

  console.log(`done: ${updated} ${dryRun ? "would be " : ""}updated, ${clamped} ${dryRun ? "would be " : ""}clamped, ${skipped} skipped`);
};

main()
  .catch((error) => {
    console.error("backfill failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

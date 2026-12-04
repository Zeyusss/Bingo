// Sets the product counters that old rows are missing to 0.
//
// totalSales and reservedStock are required Ints with a default of 0, but a
// product written before the default existed has them absent. Prisma reads an
// absent Int as 0, and then an increment or decrement on it writes null, so
// the change is lost and the counter stays 0 for good.
//
//   node scripts/backfill-product-counters.mjs            # dry run
//   node scripts/backfill-product-counters.mjs --apply    # writes
//
// Raw Mongo is used because Prisma cannot filter on an absent required field.
// Only products where the field is absent or null are touched, and they get 0.
// Running it twice is safe. Dry run by default: it prints counts and writes
// nothing. Do not run --apply against a real database without a backup.

import { PrismaClient } from "@prisma/client";

const apply = process.argv.includes("--apply");
const prisma = new PrismaClient();
const fields = ["totalSales", "reservedStock"];

for (const field of fields) {
  // { field: null } matches both an absent field and a null one in Mongo.
  const filter = { [field]: null };
  const found = await prisma.$runCommandRaw({ count: "products", query: filter });
  console.log(`${field}: ${found.n} products have it absent or null.`);
  if (apply && found.n > 0) {
    const res = await prisma.$runCommandRaw({
      update: "products",
      updates: [{ q: filter, u: { $set: { [field]: 0 } }, multi: true }],
    });
    console.log(`${field}: set to 0 on ${res.nModified} products.`);
  }
}
if (!apply) console.log("Dry run. Pass --apply to write.");
await prisma.$disconnect();

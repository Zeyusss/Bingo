// Gives cart lines written before variants existed an empty variantKey.
//
// cart_items.variantKey is a required field with a default of "". A row written
// before the field existed has it absent, and Prisma cannot read or match an
// absent required field. This sets "" on those rows only: it adds a field and
// never deletes or rewrites a row, so it cannot lose a cart line.
//
//   node scripts/backfill-cart-variant-key.mjs            # dry run
//   node scripts/backfill-cart-variant-key.mjs --apply    # writes
//
// Order of rollout:
//   1. Run this with --apply (raw Mongo, works before the schema change).
//   2. `prisma db push`: builds the [userId, productId, variantKey] unique index
//      and drops the old [userId, productId] one.
//   3. Deploy product-service.
//   4. Run this once more: a cart line the old code wrote between steps 1 and 3
//      has no variantKey yet. The second run is safe, it finds only those rows.
// BACK UP THE DATABASE BEFORE --apply.

import { PrismaClient } from "@prisma/client";

const apply = process.argv.includes("--apply");
const prisma = new PrismaClient();

// { variantKey: null } matches both an absent field and a null one. Lines that
// already have a value, including "", are never touched.
const filter = { variantKey: null };
const found = await prisma.$runCommandRaw({ count: "cart_items", query: filter });
console.log(`cart_items: ${found.n} rows have variantKey absent or null.`);
if (apply && found.n > 0) {
  const res = await prisma.$runCommandRaw({
    update: "cart_items",
    updates: [{ q: filter, u: { $set: { variantKey: "" } }, multi: true }],
  });
  console.log(`cart_items: set variantKey to "" on ${res.nModified} rows.`);
}
if (!apply) console.log("Dry run. Pass --apply to write.");
await prisma.$disconnect();

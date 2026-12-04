// Gives every product image row a position.
//
// `position` is the order the seller set, and orderedImages sorts by it. MongoDB
// puts a missing field before every number, so a row without one shows up as the
// main image of its product. New rows get a position when the product is created
// and when the seller edits the images; rows written before that have none, and
// this fills them in.
//
//   node scripts/backfill-image-positions.mjs            # dry run
//   node scripts/backfill-image-positions.mjs --apply    # writes
//
// A product's positioned rows keep their order and its unpositioned rows follow
// them in the order they were added (id order), so nothing a seller arranged
// moves. Only products that still have a row without a position are touched, but
// such a product is renumbered as a whole: every row whose position is not its
// new index gets a write, which is what closes a gap left by a deleted row.
// Running it twice is safe: the second run finds nothing to do. Dry run by
// default: it prints what it would do and writes nothing.

import { PrismaClient } from "@prisma/client";

const apply = process.argv.includes("--apply");
const prisma = new PrismaClient();

const rows = await prisma.images.findMany({
  where: { productsId: { not: null } },
  select: { id: true, productsId: true, position: true },
});

const byProduct = new Map();
for (const row of rows) {
  if (!byProduct.has(row.productsId)) byProduct.set(row.productsId, []);
  byProduct.get(row.productsId).push(row);
}

let products = 0;
let missing = 0;
for (const [productsId, group] of byProduct) {
  const unpositioned = group.filter((row) => row.position === null || row.position === undefined);
  if (unpositioned.length === 0) continue;
  products++;
  missing += unpositioned.length;
  const positioned = group
    .filter((row) => !unpositioned.includes(row))
    .sort((a, b) => a.position - b.position);
  const appended = [...unpositioned].sort((a, b) => (a.id < b.id ? -1 : 1));
  const order = [...positioned, ...appended];
  if (!apply) {
    console.log(`product ${productsId}: ${unpositioned.length} of ${group.length} rows have no position`);
    continue;
  }
  for (const [index, row] of order.entries()) {
    if (row.position === index) continue;
    await prisma.images.update({ where: { id: row.id }, data: { position: index } });
  }
  console.log(`product ${productsId}: numbered ${group.length} rows`);
}

console.log(`${products} products, ${missing} rows without a position.`);
if (!apply) console.log("Dry run. Pass --apply to write.");
await prisma.$disconnect();

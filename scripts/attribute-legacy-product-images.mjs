// Records the owning shop on product images uploaded before ownership was kept.
//
// Image deletes are refused when a row has no shop (fail closed), so old
// product images cannot be removed by anyone. A row that is attached to a
// product already tells us who owns it: the product's shop. This copies that
// shop onto the row.
//
//   node scripts/attribute-legacy-product-images.mjs            # dry run
//   node scripts/attribute-legacy-product-images.mjs --apply    # writes
//
// Only rows with no shop and no user that are attached to an existing product
// are touched. A row with no product is left alone (nothing says who owns it),
// and so is any file id whose rows would end up under two different shops. Those
// are listed in attribute-legacy-product-images.skipped.json for a human.
// Running it twice is safe: attributed rows no longer match.

import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const apply = process.argv.includes("--apply");
const prisma = new PrismaClient();

const rows = await prisma.images.findMany({
  // absent is not null on Mongo, and old rows have the fields absent
  where: {
    AND: [
      { OR: [{ shopId: null }, { shopId: { isSet: false } }] },
      { OR: [{ userId: null }, { userId: { isSet: false } }] },
    ],
  },
  select: { id: true, file_id: true, productsId: true },
});

const productIds = [...new Set(rows.map((r) => r.productsId).filter(Boolean))];
const products = productIds.length
  ? await prisma.products.findMany({
      where: { id: { in: productIds } },
      select: { id: true, shopId: true },
    })
  : [];
const shopOfProduct = new Map(products.map((p) => [p.id, p.shopId]));

// Every shop that would own each file id, counting rows that already have one.
const owned = await prisma.images.findMany({
  where: { shopId: { not: null } },
  select: { file_id: true, shopId: true },
});
const shopsByFile = new Map();
const addShop = (fileId, shopId) => {
  if (!shopsByFile.has(fileId)) shopsByFile.set(fileId, new Set());
  shopsByFile.get(fileId).add(shopId);
};
for (const o of owned) addShop(o.file_id, o.shopId);

const plan = [];
const skipped = [];
for (const row of rows) {
  const shopId = row.productsId ? shopOfProduct.get(row.productsId) : undefined;
  if (!shopId) {
    skipped.push({ id: row.id, file_id: row.file_id, reason: "no product, owner unknown" });
    continue;
  }
  plan.push({ id: row.id, file_id: row.file_id, shopId });
  addShop(row.file_id, shopId);
}
const final = plan.filter((p) => {
  if (shopsByFile.get(p.file_id).size > 1) {
    skipped.push({ id: p.id, file_id: p.file_id, reason: "file id would belong to two shops" });
    return false;
  }
  return true;
});

console.log(`${rows.length} unowned rows, ${final.length} can be attributed, ${skipped.length} skipped.`);
if (apply) {
  // The plan is what the first pass saw. A row can stop matching in between
  // (someone set its shop by hand, an upload raced us), and updateMany's own
  // count is the only number that says what this run actually wrote.
  let attributed = 0;
  for (const p of final) {
    // The where re-checks shopId is still empty so a concurrent upload is not overwritten.
    const result = await prisma.images.updateMany({
      where: { id: p.id, OR: [{ shopId: null }, { shopId: { isSet: false } }] },
      data: { shopId: p.shopId },
    });
    attributed += result.count;
  }
  console.log(`Attributed ${attributed} of ${final.length} planned rows.`);
  // Only a write run leaves a record to hand to a human; a dry run that wrote
  // it too would overwrite the previous run's list with a plan that was never
  // applied.
  if (skipped.length) {
    writeFileSync("attribute-legacy-product-images.skipped.json", JSON.stringify(skipped, null, 2));
    console.log("Skipped rows written to attribute-legacy-product-images.skipped.json");
  }
} else {
  console.log("Dry run. Pass --apply to write.");
  for (const row of skipped.slice(0, 20)) {
    console.log(`  skipped ${row.id} (file ${row.file_id}): ${row.reason}`);
  }
  if (skipped.length > 20) console.log(`  ... and ${skipped.length - 20} more`);
}
await prisma.$disconnect();

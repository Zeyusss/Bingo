// Gives the product counters that old rows are missing a correct value.
//
// totalSales and reservedStock are required Ints with a default of 0, but a
// product written before the default existed has them absent. Prisma reads an
// absent Int as 0, and then an increment or decrement on it writes null, so
// the change is lost and the counter stays 0 for good.
//
// reservedStock is not 0 by definition: it is the units a checkout session is
// holding. Writing 0 on a product that has reservations makes those units
// sellable twice, so the value is recomputed from the held reservations, and a
// product whose counter is absent but which has none is the only one that gets 0.
// totalSales is different: the sales history behind it is already gone, so 0 is
// what it gets, and the script says how many rows that is.
//
//   node scripts/backfill-product-counters.mjs            # dry run
//   node scripts/backfill-product-counters.mjs --apply    # writes
//
// Raw Mongo is used because Prisma cannot filter on an absent required field.
// Only products where a counter is absent or null are touched. Running it twice
// is safe. Dry run by default: it prints counts and writes nothing. Do not run
// --apply against a real database without a backup.

import { PrismaClient } from "@prisma/client";
import { pathToFileURL } from "url";
import { databaseName } from "./lib/db-name.mjs";

export const absent = { $or: [{ reservedStock: null }, { reservedStock: { $exists: false } }] };
export const absentSales = { $or: [{ totalSales: null }, { totalSales: { $exists: false } }] };

// reservedStock = the quantity held by reservations in state "held".
//
// Expiry is not part of the sum on purpose. The counter is maintained as the sum
// over rows in state "held": releaseReservation and the commit path flip the row
// and move the counter in the same step, and the abandonment cron flips rows whose
// checkout window ran out. A hold whose window has passed but which the cron has
// not reached yet is still a row the app will decrement when it releases it, so
// leaving it out here would make the counter disagree with the table it mirrors
// and the later release would find nothing to give back. Expired holds are the
// cron's job, not this backfill's.
export const recompute = [
  { $match: absent },
  {
    $lookup: {
      from: "stock_reservations",
      let: { productId: "$_id" },
      pipeline: [
        { $match: { $expr: { $and: [{ $eq: ["$productId", "$$productId"] }, { $eq: ["$state", "held"] }] } } },
        { $group: { _id: null, held: { $sum: "$quantity" } } },
      ],
      as: "heldReservations",
    },
  },
  { $set: { reservedStock: { $ifNull: [{ $first: "$heldReservations.held" }, 0] } } },
  { $unset: "heldReservations" },
];

// Only the counter is merged back. The pipeline's documents are a snapshot read
// before the write, so merging them whole (whenMatched: "merge" with the full
// document) would put every field of that snapshot back over any edit made in
// between: a price change, a stock change, a sale. The projection is what makes
// the merge write one field and nothing else. tests/e2e/flows.mjs runs these
// stages against a stale document to prove it.
export const counterWriteStages = [
  { $project: { reservedStock: 1 } },
  { $merge: { into: "products", on: "_id", whenMatched: "merge", whenNotMatched: "discard" } },
];

export const counterMergeStages = [...recompute, ...counterWriteStages];

const withHeld = [
  ...recompute,
  { $match: { reservedStock: { $gt: 0 } } },
  { $count: "n" },
];

async function main() {
  const apply = process.argv.includes("--apply");
  const prisma = new PrismaClient();

  const [reservedCount, salesCount, heldCount, heldSum] = await Promise.all([
    prisma.$runCommandRaw({ count: "products", query: absent }),
    prisma.$runCommandRaw({ count: "products", query: absentSales }),
    prisma.$runCommandRaw({ aggregate: "products", pipeline: withHeld, cursor: {} }),
    prisma.$runCommandRaw({
      aggregate: "products",
      pipeline: [...recompute, { $group: { _id: null, total: { $sum: "$reservedStock" } } }],
      cursor: {},
    }),
  ]);

  const heldProducts = heldCount?.cursor?.firstBatch?.[0]?.n ?? 0;
  const units = heldSum?.cursor?.firstBatch?.[0]?.total ?? 0;

  console.log(`reservedStock: ${reservedCount.n} products have it absent or null.`);
  console.log(`  ${heldProducts} of them have held reservations, holding ${units} units: they get the recomputed count, not 0.`);
  console.log(`  ${reservedCount.n - heldProducts} have no held reservations and get 0.`);
  console.log(`totalSales: ${salesCount.n} products have it absent or null, set to 0 (the history is not recoverable).`);

  if (!apply) {
    console.log("Dry run. Pass --apply to write.");
  } else {
    console.log(`Writing to database: ${await databaseName(prisma)}`);
    if (reservedCount.n > 0) {
      await prisma.$runCommandRaw({
        aggregate: "products",
        pipeline: counterMergeStages,
        cursor: {},
      });
      // Counted after the write: the number above was read before it, and
      // anything written to these products in between would make it wrong.
      const stillAbsent = await prisma.$runCommandRaw({ count: "products", query: absent });
      console.log(
        `reservedStock: recomputed and written on ${reservedCount.n - stillAbsent.n} products (${reservedCount.n} were read as absent or null).`,
      );
    }
    if (salesCount.n > 0) {
      const res = await prisma.$runCommandRaw({
        update: "products",
        updates: [{ q: absentSales, u: { $set: { totalSales: 0 } }, multi: true }],
      });
      console.log(`totalSales: set to 0 on ${res.nModified} products.`);
    }
  }
  await prisma.$disconnect();
}

// Importable for the fixture in tests/e2e/flows.mjs; runs only when executed.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

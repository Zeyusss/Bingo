// Give the orders written before the numbers existed one, in the order they were placed.
//
// `orders.orderNumber` is the label a buyer reads out and support searches by. New orders
// get one inside the checkout transaction (apps/order-service/src/utils/order-number.ts);
// this fills in the rows that were written before that column existed, oldest first, so the
// sequence reads as a history rather than a shuffle.
//
// It refuses before it writes anything when the counter is behind the highest number already on
// an order - a block from a behind counter overlaps numbers in use, and the unique index would
// stop the run partway with the counter already moved. That refusal is what makes the rest
// routine: see scripts/lib/order-number-backfill.js for why, and for the block reservation that
// makes it safe on a live database.
//
//   node scripts/backfill-order-numbers.mjs           # dry run: what it would assign, to whom
//   node scripts/backfill-order-numbers.mjs --apply   # write it
//
// Running it twice is safe: the second run finds nothing missing and exits 0. It refuses to
// overwrite a number that is already there, and it checks at the end that no two orders carry
// the same one.
import { PrismaClient } from "@prisma/client";
import { runBackfill } from "./lib/order-number-backfill.js";

// The same two constants as packages/utils/order-number.ts and
// create-order-number-index.mjs; a spec pins all three together.
const ORDER_NUMBER_PREFIX = "ORD";
const ORDER_NUMBER_START = 1001;
const COUNTER_COLLECTION = "order_number_counter";
const COUNTER_ID = "order_number";

const APPLY = process.argv.slice(2).includes("--apply");
const prisma = new PrismaClient();

runBackfill({
  prisma,
  apply: APPLY,
  prefix: ORDER_NUMBER_PREFIX,
  start: ORDER_NUMBER_START,
  counterCollection: COUNTER_COLLECTION,
  counterId: COUNTER_ID,
})
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(error?.message ?? error);
    await prisma.$disconnect();
    process.exit(1);
  });

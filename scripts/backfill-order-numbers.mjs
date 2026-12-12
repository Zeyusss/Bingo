// Give the orders written before the numbers existed one, in the order they were placed.
//
// `orders.orderNumber` is the label a buyer reads out and support searches by. New orders
// get one inside the checkout transaction (apps/order-service/src/utils/order-number.ts);
// this fills in the rows that were written before that column existed, oldest first, so the
// sequence reads as a history rather than a shuffle.
//
// It reserves its block BEFORE it assigns anything: one `$inc` on the counter moves it by the
// number of rows still missing a number, and the block it hands back is then written row by
// row. That is what makes it safe on a live database - a checkout allocating while this runs
// takes numbers from above the block, never inside it, so the two cannot collide. A row that
// is given a number by something else while this runs is left alone (the update is guarded on
// the field being absent) and its number stays unused: a gap, which is the accepted cost, and
// never a duplicate.
//
//   node scripts/backfill-order-numbers.mjs           # dry run: what it would assign, to whom
//   node scripts/backfill-order-numbers.mjs --apply   # write it
//
// Running it twice is safe: the second run finds nothing missing and exits 0. It refuses to
// overwrite a number that is already there, and it checks at the end that no two orders carry
// the same one.
import { PrismaClient } from "@prisma/client";

// The same two constants as packages/utils/order-number.ts and
// create-order-number-index.mjs; a spec pins all three together.
const ORDER_NUMBER_PREFIX = "ORD";
const ORDER_NUMBER_START = 1001;
const COUNTER_COLLECTION = "order_number_counter";
const COUNTER_ID = "order_number";

const APPLY = process.argv.slice(2).includes("--apply");
const prisma = new PrismaClient();

const label = (sequence) => `${ORDER_NUMBER_PREFIX}-${sequence}`;

// A raw reply carries an ObjectId as an EJSON tag rather than a live ObjectId, and String()
// on that renders "[object Object]". The id goes straight back into the next command, so it
// is passed through unchanged when it is already EJSON.
const idOf = (value) => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value.toHexString === "function") return value.toHexString();
  if (typeof value.$oid === "string") return value.$oid;
  return String(value);
};

const counterRow = async () => {
  const answer = await prisma.$runCommandRaw({
    find: COUNTER_COLLECTION,
    filter: { _id: COUNTER_ID },
    limit: 1,
  });
  return answer?.cursor?.firstBatch?.[0] ?? null;
};

const rowsWithoutANumber = async () => {
  const answer = await prisma.$runCommandRaw({
    find: "orders",
    // The field is absent, not null: every row written before the column existed has no key
    // at all, and `$exists: false` is the only filter that says that. A null would be a row
    // somebody deliberately blanked, which is also missing a number and is filled here.
    filter: { $or: [{ orderNumber: { $exists: false } }, { orderNumber: null }] },
    sort: { createdAt: 1, _id: 1 },
    projection: { _id: 1, createdAt: 1, total: 1, status: 1 },
    batchSize: 1000,
  });
  return answer?.cursor?.firstBatch ?? [];
};

const main = async () => {
  const rows = await rowsWithoutANumber();
  if (rows.length === 0) {
    console.log("Every order already carries a number; nothing to backfill.");
    return 0;
  }

  // A counter that has never been seeded starts where the sequence starts, rather than
  // numbering the platform's oldest orders 1, 2, 3 - the same choice
  // create-order-number-index.mjs makes. Read here, written below and only when applying:
  // a dry run writes nothing at all.
  const counter = await counterRow();
  const highWater = Number.isSafeInteger(Number(counter?.seq))
    ? Number(counter.seq)
    : ORDER_NUMBER_START - 1;
  const from = highWater + 1;
  const to = from + rows.length - 1;

  console.log(
    `${rows.length} order(s) without a number; ${APPLY ? "assigning" : "would assign"} ${label(from)} to ${label(to)} in creation order.`,
  );
  const oldest = rows[0];
  const newest = rows[rows.length - 1];
  console.log(
    `  oldest: ${idOf(oldest?._id)} placed ${new Date(oldest?.createdAt).toISOString()}`,
  );
  console.log(
    `  newest: ${idOf(newest?._id)} placed ${new Date(newest?.createdAt).toISOString()}`,
  );

  if (!APPLY) {
    console.log("Dry run: nothing written. Re-run with --apply to assign them.");
    return 0;
  }

  if (!counter) {
    try {
      await prisma.$runCommandRaw({
        insert: COUNTER_COLLECTION,
        documents: [{ _id: COUNTER_ID, seq: ORDER_NUMBER_START - 1 }],
      });
      console.log(`${COUNTER_COLLECTION}/${COUNTER_ID} seeded at ${ORDER_NUMBER_START - 1}.`);
    } catch (error) {
      // Another process seeded it between the read and the insert. The row exists, which is
      // all the reservation needs.
      if (!String(error?.message ?? error).toLowerCase().includes("duplicate")) throw error;
    }
  }

  // The block is reserved first, in one atomic move, so a checkout running now allocates
  // above it rather than into it.
  const moved = await prisma.$runCommandRaw({
    findAndModify: COUNTER_COLLECTION,
    query: { _id: COUNTER_ID },
    update: { $inc: { seq: rows.length } },
    upsert: true,
    new: true,
  });
  const reserved = Number(moved?.value?.seq ?? NaN);
  if (!Number.isSafeInteger(reserved)) {
    console.error(
      "The counter did not answer with a number after the reservation; nothing was assigned. Check order_number_counter before running again.",
    );
    return 1;
  }
  const blockStart = reserved - rows.length + 1;
  if (blockStart !== from) {
    // Another writer moved the counter between the read and the reservation. The block it
    // handed back is still a block nobody else holds, so it is safe to use - but the numbers
    // are not the ones this run printed, so say so rather than letting the output lie.
    console.log(
      `The counter moved while this ran: assigning ${label(blockStart)} to ${label(reserved)} instead.`,
    );
  }
  return assign(rows, blockStart, rows.length);
};

const assign = async (rows, first, count) => {
  let written = 0;
  let skipped = 0;
  for (let index = 0; index < count; index++) {
    const row = rows[index];
    const number = label(first + index);
    const result = await prisma.$runCommandRaw({
      update: "orders",
      updates: [
        {
          q: { _id: row._id, $or: [{ orderNumber: { $exists: false } }, { orderNumber: null }] },
          u: { $set: { orderNumber: number } },
          multi: false,
        },
      ],
    });
    if (Number(result?.nModified ?? 0) === 1) {
      written += 1;
    } else {
      // Something else numbered this row between the read and the write. The number it
      // would have taken stays unused: a gap, never a duplicate.
      skipped += 1;
    }
  }

  const duplicates = await prisma.$runCommandRaw({
    aggregate: "orders",
    pipeline: [
      { $match: { orderNumber: { $gt: "" } } },
      { $group: { _id: "$orderNumber", n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
      { $limit: 20 },
    ],
    cursor: {},
  });
  const shared = duplicates?.cursor?.firstBatch ?? [];
  console.log(`Assigned ${written} number(s)${skipped ? `, skipped ${skipped} row(s) numbered by someone else` : ""}.`);
  if (shared.length) {
    for (const group of shared) console.error(`DUPLICATE ${String(group?._id)} on ${group?.n} orders`);
    return 1;
  }
  const remaining = await rowsWithoutANumber();
  if (remaining.length) {
    console.error(
      `${remaining.length} order(s) still have no number. Re-run this script: it fills what is left, in creation order.`,
    );
    return 1;
  }
  console.log("Every order carries a number and no two share one.");
  return 0;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(error?.message ?? error);
    await prisma.$disconnect();
    process.exit(1);
  });

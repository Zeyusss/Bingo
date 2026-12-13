// The body of scripts/backfill-order-numbers.mjs, kept out of the runner so a spec can drive
// it against a fake client. The runner owns the argv, the PrismaClient and the exit code; this
// owns what the readings mean and what gets written.
//
// The job itself is unchanged: reserve a block from the counter in one atomic move, then write
// one number per row, guarded on the row still having none. What is added is a refusal in front
// of it, because the reservation is only safe when the counter is at or above the highest number
// already on an order:
//
// - The block comes from `order_number_counter`, not from the orders. A counter that is BEHIND
//   the data (or absent on a database whose orders already carry numbers) hands out a block that
//   overlaps numbers in use. Every write is guarded on the row having no number, so nothing is
//   overwritten - but the `$set` breaks the unique index on orders(orderNumber) and the command
//   throws. There is no recovery from that inside the run: the rows before it are written, the
//   counter has already moved by the whole block, and the duplicate and completeness checks at
//   the end never run. That is an incident with a half-numbered collection in it, from a script
//   whose whole point is that it can be run by hand on a live database.
// - So the high-water is read first, numerically, by the same rule the boot check and
//   create-order-number-index.mjs use, and a counter below it stops the run before the first
//   write. Nothing is written on that path - not the seed insert, not the `$inc`, not a row - and
//   the message names the number it found and the script that raises the counter, which is the
//   same repair the order service performs at boot.
// - A counter at or above the high-water proceeds exactly as before, and so does a counter that
//   is ahead of the data: a gap in the sequence is cosmetic, and moving a counter backwards is how
//   numbers get handed out twice.
//
// A label that is not a number this platform writes is counted and named, not refused. It cannot
// collide with the block either way: a canonical label below the start of the sequence, or one
// carrying anything besides ORD-<digits>, is never equal to a label the block produces.

const idOf = (value) => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value.toHexString === "function") return value.toHexString();
  if (typeof value.$oid === "string") return value.$oid;
  return String(value);
};

/**
 * A row's `createdAt`, whichever form the driver hands it back in.
 *
 * `$runCommandRaw` returns BSON dates as extended JSON - `{ $date: "2026-12-01T01:00:00Z" }` -
 * and not as Date objects, so `new Date(row.createdAt)` is Invalid Date and `.toISOString()`
 * throws `RangeError: Invalid time value`. That threw on the line below the plan text, on the
 * success path only: every refusal returns before it, which is why the refusal was proved live
 * on a database and the run that actually writes could not run at all.
 *
 * `idOf` above unwraps `$oid` for the same reason. This is the date's version of it, and it
 * takes all three shapes so the same code reads a raw reply and a typed one: extended JSON
 * (`$date` as a string, or as `{ $numberLong }`), a Date, and an ISO string.
 */
const instantOf = (value) => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (value && typeof value === "object") {
    const raw = "$date" in value ? value.$date : value;
    if (raw && typeof raw === "object" && "$numberLong" in raw) {
      const parsed = new Date(Number(raw.$numberLong));
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    if (typeof raw === "string" || typeof raw === "number") return instantOf(raw);
  }
  return null;
};

/** The row's placement, printed; a row whose date cannot be read says so rather than throwing. */
const placedAt = (value) => {
  const instant = instantOf(value);
  return instant ? instant.toISOString() : "at a createdAt this run could not read";
};

/**
 * The highest number on an order, taken NUMERICALLY, and the labels that could not be read.
 *
 * Mongo compares strings, so a `$max` over the label answers ORD-9999 on a database that has
 * reached ORD-10000, and a counter seeded or compared against that is a counter that mints
 * duplicates. The label is split, the digits converted, the largest number taken; and the WHOLE
 * label is checked against the canonical shape rather than two slices, because `$eq` on the
 * prefix plus a convertible second segment accepts ORD-1001-extra and ORD-0001.
 *
 * The same pipeline as apps/order-service/src/utils/order-number-index.ts and
 * scripts/create-order-number-index.mjs. It is duplicated because this runs on bare `node` and
 * cannot import the TypeScript one; a spec pins the stages that carry the decision.
 */
const highWaterPipeline = ({ prefix, start }) => [
  { $match: { orderNumber: { $gt: "" } } },
  {
    $project: {
      label: "$orderNumber",
      digits: { $arrayElemAt: [{ $split: ["$orderNumber", "-"] }, 1] },
    },
  },
  {
    $project: {
      label: 1,
      seq: {
        $cond: [
          { $gte: [{ $convert: { input: "$digits", to: "long", onError: null, onNull: null } }, start] },
          { $convert: { input: "$digits", to: "long", onError: null, onNull: null } },
          null,
        ],
      },
      shaped: { $regexMatch: { input: "$label", regex: `^${prefix}-[1-9][0-9]*$` } },
    },
  },
  {
    $group: {
      _id: null,
      highest: { $max: { $cond: ["$shaped", "$seq", null] } },
      unreadable: { $sum: { $cond: [{ $and: ["$shaped", { $ne: ["$seq", null] }] }, 0, 1] } },
      unreadableSample: {
        $max: { $cond: [{ $and: ["$shaped", { $ne: ["$seq", null] }] }, null, "$label"] },
      },
    },
  },
];

const readHighWater = async (prisma, { prefix, start }) => {
  const answer = await prisma.$runCommandRaw({
    aggregate: "orders",
    pipeline: highWaterPipeline({ prefix, start }),
    cursor: {},
  });
  const row = answer?.cursor?.firstBatch?.[0];
  const highest = row?.highest;
  const value = highest === undefined || highest === null ? null : Number(highest);
  return {
    highest: value !== null && Number.isSafeInteger(value) ? value : null,
    unreadable: Number(row?.unreadable ?? 0),
    unreadableSample: row?.unreadableSample ?? null,
  };
};

const label = (prefix, sequence) => `${prefix}-${sequence}`;

/**
 * Whether the block this run would reserve is free, given the counter and the data.
 *
 * `counterSeq` is the number the counter currently holds, already normalised by the caller: the
 * script treats a counter it cannot read as a number as absent, and seeds at `start - 1`. So an
 * absent counter arrives here as `start - 1`, and the comparison below covers "missing counter on
 * a database whose orders already carry numbers" without a second rule for it.
 */
const preflight = ({
  counterSeq,
  counterPresent = true,
  highWater,
  unreadable = 0,
  unreadableSample = null,
  prefix,
  start,
  counterCollection,
  counterId,
}) => {
  const where = `${counterCollection}/${counterId}`;
  const highest = highWater === null || highWater === undefined ? start - 1 : Number(highWater);

  if (highest > Number(counterSeq)) {
    const found = `orders already carry up to ${label(prefix, highest)}`;
    const what = counterPresent
      ? `the counter says the next number is ${label(prefix, Number(counterSeq) + 1)}, but ${found}`
      : `${where} is missing, and ${found}`;
    return {
      proceed: false,
      highWater: highest,
      message:
        `${what}. Assigning from there would write a number that is already on an order, and the unique index would refuse it partway through with the counter already moved. Nothing was written. ` +
        `Run \`node scripts/create-order-number-index.mjs\` first: it raises ${where} to the highest number on an order, which is the same repair the order service makes at boot. Then run this again.`,
    };
  }

  const note =
    unreadable > 0
      ? ` (${String(unreadableSample)} is not a number this platform writes and was left out of that comparison; it cannot equal a number this run assigns.)`
      : "";

  return { proceed: true, highWater: highest, message: `the counter is at or above the highest number on an order${note}` };
};

const counterRow = async (prisma, counterCollection, counterId) => {
  const answer = await prisma.$runCommandRaw({
    find: counterCollection,
    filter: { _id: counterId },
    limit: 1,
  });
  return answer?.cursor?.firstBatch?.[0] ?? null;
};

const rowsWithoutANumber = async (prisma) => {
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

const assign = async ({ prisma, rows, first, count, prefix, log }) => {
  let written = 0;
  let skipped = 0;
  for (let index = 0; index < count; index++) {
    const row = rows[index];
    const number = label(prefix, first + index);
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
  log(`Assigned ${written} number(s)${skipped ? `, skipped ${skipped} row(s) numbered by someone else` : ""}.`);
  if (shared.length) {
    for (const group of shared) log(`DUPLICATE ${String(group?._id)} on ${group?.n} orders`, true);
    return 1;
  }
  const remaining = await rowsWithoutANumber(prisma);
  if (remaining.length) {
    log(
      `${remaining.length} order(s) still have no number. Re-run this script: it fills what is left, in creation order.`,
      true,
    );
    return 1;
  }
  log("Every order carries a number and no two share one.");
  return 0;
};

/**
 * Run the backfill and return the exit code. `log(text, isError)` prints; the runner decides
 * where. No write happens before `preflight` has said the block is free.
 */
const runBackfill = async ({
  prisma,
  apply = false,
  prefix,
  start,
  counterCollection,
  counterId,
  log = (text) => console.log(text),
  logError = (text) => console.error(text),
}) => {
  const rows = await rowsWithoutANumber(prisma);
  if (rows.length === 0) {
    log("Every order already carries a number; nothing to backfill.");
    return 0;
  }

  const counter = await counterRow(prisma, counterCollection, counterId);
  const counterSeq = Number.isSafeInteger(Number(counter?.seq)) ? Number(counter.seq) : start - 1;

  // Before the seed, before the reservation, before anything: a block is only free if the
  // counter has already reached the numbers in use.
  let high;
  try {
    high = await readHighWater(prisma, { prefix, start });
  } catch (failure) {
    logError(
      `The highest number on an order could not be read (${failure?.message ?? failure}), so there is no way to tell whether the block this run would assign is free. Nothing was written. Run \`node scripts/create-order-number-index.mjs --verify\` first.`,
    );
    return 1;
  }

  const verdict = preflight({
    counterSeq,
    counterPresent: Boolean(counter),
    highWater: high.highest,
    unreadable: high.unreadable,
    unreadableSample: high.unreadableSample,
    prefix,
    start,
    counterCollection,
    counterId,
  });
  if (!verdict.proceed) {
    logError(verdict.message);
    return 1;
  }
  if (high.unreadable > 0) {
    log(
      `orders carry ${String(high.unreadableSample)}, which is not a number this platform writes; the counter was compared against the numbers that could be read.`,
    );
  }

  // A counter that has never been seeded starts where the sequence starts, rather than
  // numbering the platform's oldest orders 1, 2, 3 - the same choice
  // create-order-number-index.mjs makes. Read here, written below and only when applying:
  // a dry run writes nothing at all.
  const from = counterSeq + 1;
  const to = from + rows.length - 1;

  log(
    `${rows.length} order(s) without a number; ${apply ? "assigning" : "would assign"} ${label(prefix, from)} to ${label(prefix, to)} in creation order.`,
  );
  const oldest = rows[0];
  const newest = rows[rows.length - 1];
  log(`  oldest: ${idOf(oldest?._id)} placed ${placedAt(oldest?.createdAt)}`);
  log(`  newest: ${idOf(newest?._id)} placed ${placedAt(newest?.createdAt)}`);

  if (!apply) {
    log("Dry run: nothing written. Re-run with --apply to assign them.");
    return 0;
  }

  if (!counter) {
    try {
      await prisma.$runCommandRaw({
        insert: counterCollection,
        documents: [{ _id: counterId, seq: start - 1 }],
      });
      log(`${counterCollection}/${counterId} seeded at ${start - 1}.`);
    } catch (failure) {
      // Another process seeded it between the read and the insert. The row exists, which is
      // all the reservation needs.
      if (!String(failure?.message ?? failure).toLowerCase().includes("duplicate")) throw failure;
    }
  }

  // The block is reserved first, in one atomic move, so a checkout running now allocates
  // above it rather than into it.
  const moved = await prisma.$runCommandRaw({
    findAndModify: counterCollection,
    query: { _id: counterId },
    update: { $inc: { seq: rows.length } },
    upsert: true,
    new: true,
  });
  const reserved = Number(moved?.value?.seq ?? NaN);
  if (!Number.isSafeInteger(reserved)) {
    logError(
      "The counter did not answer with a number after the reservation; nothing was assigned. Check order_number_counter before running again.",
    );
    return 1;
  }
  const blockStart = reserved - rows.length + 1;
  if (blockStart !== from) {
    // Another writer moved the counter between the read and the reservation. The block it
    // handed back is still a block nobody else holds, so it is safe to use - but the numbers
    // are not the ones this run printed, so say so rather than letting the output lie.
    log(`The counter moved while this ran: assigning ${label(prefix, blockStart)} to ${label(prefix, reserved)} instead.`);
  }
  return assign({ prisma, rows, first: blockStart, count: rows.length, prefix, log: (text, isError) => (isError ? logError(text) : log(text)) });
};

module.exports = { runBackfill, preflight, readHighWater, highWaterPipeline, rowsWithoutANumber, idOf, instantOf, placedAt };

// One number per order: the partial unique index Prisma cannot declare, and the counter
// row the sequence needs.
//
// `orders.orderNumber` is the label a buyer reads out on the phone. The allocator
// (utils/order-number.ts) makes a duplicate impossible by construction - one document, one
// atomic `$inc` - but "impossible by construction" is a claim about code, and the column is
// also written by a backfill script and by anyone with a mongo shell. The index is what
// makes the claim a property of the database: two orders cannot carry ORD-1042, whoever
// wrote them.
//
// Two shapes that look right are both wrong:
//
// - `orderNumber String? @unique` in the schema. MongoDB indexes a missing field as null,
//   so a plain unique index allows exactly ONE order without a number, and every row
//   written before the column existed has none: the index could not even be built, and the
//   first two legacy orders refuse it.
// - A partial index declared in the schema. Prisma cannot express one, so `prisma db push`
//   never creates it, and a schema line that reads like a guard while producing no index is
//   worse than no line at all.
//
// So the index is created by `scripts/create-order-number-index.mjs`, the way the
// withdrawal reference index is, and this is the boot check that stops the service serving
// without it - the same shape as utils/withdrawal-reference-index.ts, with its own matcher
// because that one refuses a partial or sparse index on purpose (the keys it asserts cover
// every document, and this key covers only the documents that carry a number).
import { ORDER_NUMBER_COUNTER_ID, ORDER_NUMBER_PREFIX, ORDER_NUMBER_START } from "@packages/utils/order-number";
import { IndexPrerequisiteError } from "./boot-index-report";

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };
type CounterClient = RawClient & {
  order_number_counter: {
    findUnique: (args: any) => PromiseLike<any>;
    upsert: (args: any) => PromiseLike<any>;
    updateMany: (args: any) => PromiseLike<any>;
  };
};

export const ORDER_NUMBER_INDEX = "orders_one_number_per_order";

/**
 * The name this process actually found, for the checkout to compare a duplicate against.
 *
 * Not the constant above. The matcher below accepts a hand-written equivalent index under a
 * name of its own, and a duplicate raised by that index is the same fault as one raised by the
 * script's - so the comparison has to be against what the boot check discovered, or a database
 * somebody built by hand would have its faults read as contention. Empty until the check has
 * run; the checkout treats "not discovered" as "cannot confirm" and retries the way it always
 * did rather than refusing a checkout over a name nobody read.
 */
let discoveredIndexNames: string[] = [ORDER_NUMBER_INDEX];

/**
 * Every index name the matcher below accepts, and the constant until a boot has looked.
 *
 * A set rather than one name because two equivalent indexes can exist - an ascending and a
 * descending key both pass the matcher - and Mongo reports whichever one refused the write. The
 * constant is the default rather than an empty string so the classification still means
 * something in a process that never ran the boot check: the script's own name is the one a
 * correct database carries, and a hand-named index replaces it as soon as boot has read the
 * collection.
 */
export const orderNumberIndexNames = (): string[] => discoveredIndexNames;

/** The first name the boot check found, for the log line that names it. */
export const orderNumberIndexName = (): string => discoveredIndexNames[0] ?? ORDER_NUMBER_INDEX;

/**
 * The filter the index has to carry, and the only one that works.
 *
 * `{ $gt: "" }` leaves every row without a number out. BSON sorts null and a missing field
 * below every string, so both are excluded and the many legacy orders do not collide on one
 * key. An empty string is excluded too, which is right: a blank label is not a number.
 *
 * `{ $type: "string" }` says the same thing more plainly and cannot be used, measured on
 * this stack for the withdrawal reference index: Prisma reads a `$`-prefixed key in a raw
 * reply as a tagged value, so `listIndexes` throws "Unknown tagged value" on a collection
 * carrying an index whose filter names `$type` - and a boot check that cannot read the
 * collection it asserts is worse than no check.
 */
const carriesANumber = (filter: any): boolean => {
  if (!filter || typeof filter !== "object") return false;
  const keys = Object.keys(filter);
  if (keys.length !== 1 || keys[0] !== "orderNumber") return false;
  const only = filter.orderNumber;
  if (!only || typeof only !== "object") return false;
  const operators = Object.keys(only);
  return operators.length === 1 && operators[0] === "$gt" && only.$gt === "";
};

// Matched by shape, not by name, so the script's name and a hand-written createIndex both
// pass. Direction is not part of it: the number is looked up by equality, so a descending
// key serves the guard the same and refusing one would stop a service over a database that
// is fine.
const isOneNumberPerOrder = (index: any) => {
  if (index?.unique !== true || !index?.key) return false;
  if (index?.sparse === true) return false;
  const keyed = Object.keys(index.key);
  if (keyed.length !== 1 || keyed[0] !== "orderNumber") return false;
  if (Math.abs(Number(index.key.orderNumber)) !== 1) return false;
  return carriesANumber(index.partialFilterExpression);
};

/**
 * Where a missing counter should resume: above the highest number already on an order, or at
 * the start of the sequence when no order carries one.
 *
 * Refuses rather than guesses when the highest number cannot be read as one - a value written
 * by hand that the allocator would never produce means somebody has been in the collection, and
 * a boot that quietly continued from a number of its own choosing would mint duplicates.
 */
type HighWater = { highest: number | null; unreadable: number; unreadableSample: string | null };

/** The highest number on an order, numerically, and how many labels could not be read. */
export const readHighWater = async (prisma: CounterClient): Promise<HighWater> => {
  let answer: any;
  try {
    // The maximum is taken NUMERICALLY, not over the label. Mongo compares strings, and
    // "ORD-9999" sorts above "ORD-10000" because "9" > "1" at the fifth character - so a $max
    // over the label answers 9999 on a database that has reached 10000, the counter is seeded at
    // 9999, and the next checkout is refused by the unique index it was just seeded against.
    // The label is split, the digits converted, and the largest NUMBER wins. A label this
    // platform did not write is counted rather than ignored, because seeding over one is a
    // guess and the guess is what mints duplicates.
    answer = await prisma.$runCommandRaw({
      aggregate: "orders",
      pipeline: [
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
            // Below the start of the sequence is not a number this platform wrote either:
            // ORD-5 is canonical in shape and impossible in fact.
            seq: {
              $cond: [
                { $gte: [{ $convert: { input: "$digits", to: "long", onError: null, onNull: null } }, ORDER_NUMBER_START] },
                { $convert: { input: "$digits", to: "long", onError: null, onNull: null } },
                null,
              ],
            },
            // The WHOLE label, not two slices. `$eq` on the prefix plus a convertible second
            // segment accepts ORD-1001-extra, ORD-0001 and ORD-1001abc - labels this platform
            // never writes, inside a guard that claims to fail closed on exactly those.
            // `$label`, not `$orderNumber`: the projection above replaced the field with `label`,
            // and a regex against a field that no longer exists matches nothing - which made every
            // populated database read as unreadable the moment this ran against real data.
            shaped: { $regexMatch: { input: "$label", regex: "^ORD-[1-9][0-9]*$" } },
          },
        },
        {
          $group: {
            _id: null,
            // Only a canonical, in-range number can be the high-water. `seq` is computed for
            // every row, so a plain $max over it would let ORD-10001-extra set the maximum on a
            // path where an unreadable label is a warning rather than a refusal.
            highest: { $max: { $cond: ["$shaped", "$seq", null] } },
            unreadable: { $sum: { $cond: [{ $and: ["$shaped", { $ne: ["$seq", null] }] }, 0, 1] } },
            unreadableSample: {
              $max: { $cond: [{ $and: ["$shaped", { $ne: ["$seq", null] }] }, null, "$label"] },
            },
          },
        },
      ],
      cursor: {},
    });
  } catch (error) {
    throw new Error(
      `order_number_counter/${ORDER_NUMBER_COUNTER_ID} is missing and the orders carrying a number could not be read (${(error as Error)?.message ?? error}), so there is no safe number to resume from. Restore the counter from the backup that has it, or start the service against a database whose counter exists.`,
      { cause: error },
    );
  }
  const row = answer?.cursor?.firstBatch?.[0];
  const highest = row?.highest;
  const value = highest === undefined || highest === null ? null : Number(highest);
  return {
    highest: value !== null && Number.isSafeInteger(value) ? value : null,
    unreadable: Number(row?.unreadable ?? 0),
    unreadableSample: row?.unreadableSample ?? null,
  };
};

const seedValue = async (prisma: CounterClient): Promise<number> => {
  const high = await readHighWater(prisma);
  if (high.unreadable > 0) {
    throw new Error(
      `order_number_counter/${ORDER_NUMBER_COUNTER_ID} is missing and orders carry ${String(high.unreadableSample)}, which is not a number this platform writes. Refusing to seed a sequence over it: restore the counter from the backup that has it.`,
    );
  }
  if (high.highest === null) return ORDER_NUMBER_START - 1;
  if (high.highest < ORDER_NUMBER_START - 1) {
    throw new Error(
      `order_number_counter/${ORDER_NUMBER_COUNTER_ID} is missing and the highest number on an order reads ${String(high.highest)}, which is not a number this platform writes. Refusing to seed a sequence over it: restore the counter from the backup that has it.`,
    );
  }
  return high.highest;
};

/**
 * Read whether `orders` carries the partial unique index on `orderNumber`. Returns the name it
 * found, and throws `IndexPrerequisiteError` when it is not there.
 *
 * Read-only on purpose: the boot gather checks every index before it writes anything, so the
 * counter below cannot be seeded by a boot that is going to refuse.
 */
export const readOrderNumberIndex = async (prisma: CounterClient): Promise<string> => {
  let answer: any;
  try {
    answer = await prisma.$runCommandRaw({ listIndexes: "orders" });
  } catch (error) {
    throw new Error(
      `orders cannot be listed (${(error as Error)?.message ?? error}). The order number is unique through an index the deploy creates; run \`node scripts/create-order-number-index.mjs\` before starting the service.`,
      { cause: error },
    );
  }
  const indexes = answer?.cursor?.firstBatch ?? [];
  const found = indexes.filter(isOneNumberPerOrder);
  if (found.length === 0) {
    const names = indexes.map((index: any) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `orders has no partial unique index on (orderNumber) over the rows that carry a number - found ${names || "none"}. Without it two orders can carry the same number, and the number is what a buyer and a support agent both use to name one order. Run \`node scripts/create-order-number-index.mjs\` before starting the service.`,
    );
  }

  // Recorded before anything can fail below it: the checkout classifies a duplicate key
  // against this name, and it must be the index that is actually guarding this database.
  discoveredIndexNames = found.map((index: any) => String(index.name ?? "")).filter(Boolean);
  return orderNumberIndexName();
};

/**
 * Make sure the sequence row exists and is not behind the data. Returns whether this call
 * seeded it.
 *
 * Seeded here rather than left to the first checkout because the allocation is inside the
 * order's transaction: a create-if-missing there would be a create racing another create
 * inside a transaction, which aborts with a duplicate key that is not a write conflict and
 * surfaces as a 500 to a buyer. A row that exists before the first checkout makes that path
 * unreachable. `update: {}` is deliberate - an existing counter is never reset by a boot.
 *
 * It writes, so the boot gather calls it only after every index check has passed: a boot that
 * is going to refuse must not have seeded anything.
 */
export const seedOrderNumberCounter = async (prisma: CounterClient): Promise<boolean> => {
  const existing = await prisma.order_number_counter.findUnique({
    where: { id: ORDER_NUMBER_COUNTER_ID },
  });
  let seededCounter = false;
  if (!existing) {
    // Seeding blind is only safe on a platform with no orders. A database that already
    // carries ORD-1042 and has lost its counter would be seeded at 1000, every checkout would
    // then hand out a number already on an order, the unique index would refuse it, and the
    // service would be down until somebody noticed - correctly refused, and down. So the seed
    // continues from the highest number already written, and refuses rather than guesses when
    // one cannot be read.
    const seed = await seedValue(prisma);
    try {
      await prisma.order_number_counter.upsert({
        where: { id: ORDER_NUMBER_COUNTER_ID },
        create: { id: ORDER_NUMBER_COUNTER_ID, seq: seed },
        update: {},
      });
      seededCounter = true;
    } catch (error) {
      // Another instance seeded it between the read and the write. The row exists, which
      // is the whole requirement; a duplicate key here is the race losing, not a defect.
      const code = (error as any)?.code;
      if (code !== "P2002") throw error;
    }
  } else {
    // A counter that EXISTS but is behind the data is the same outage as a missing one, and the
    // index does not prevent it: the counter reads 1000, an order already carries ORD-1001, the
    // first checkout proposes 1001, the index refuses it, the transaction rolls the increment
    // back to 1000 - and every identical attempt after that stays stuck. The unique index makes
    // the duplicate impossible to ISSUE; it does not make the sequence catch up. So the existing
    // counter is checked against the highest number on an order and raised to it.
    //
    // Raised, never lowered, and only through a guard on the value itself: two instances booting
    // at once both see the same high-water and both try, and the one that lands second matches
    // nothing because `seq` has already moved. A counter ahead of the data is left exactly where
    // it is - a gap in the sequence is cosmetic, and moving a counter backwards is how numbers
    // get handed out twice.
    const high = await readHighWater(prisma);
    if (high.unreadable > 0) {
      // Not a refusal: the counter exists and the index is in place, so nothing can be minted
      // twice. The label is named because it means somebody wrote one by hand.
      console.warn(
        `orders carry ${String(high.unreadableSample)}, which is not a number this platform writes; the counter was compared against the numbers that could be read.`,
      );
    }
    const highest = high.highest;
    if (highest !== null && Number(existing.seq) < highest) {
      const raised = await prisma.order_number_counter.updateMany({
        where: { id: ORDER_NUMBER_COUNTER_ID, seq: { lt: highest } },
        data: { seq: highest },
      });
      if (raised.count === 1) {
        console.log(
          `order_number_counter/${ORDER_NUMBER_COUNTER_ID} was behind the orders at ${Number(existing.seq)} and has been raised to ${highest}; the next order is ${ORDER_NUMBER_PREFIX}-${highest + 1}.`,
        );
      }
    }
  }

  return seededCounter;
};

/**
 * Throw unless `orders` carries the partial unique index on `orderNumber`, and make sure the
 * sequence row exists. Returns the index name it found and whether it seeded the counter.
 *
 * The two halves are separate exports because the boot gather needs them apart: the read has to
 * happen with every other index check, and the write only once none of them failed.
 */
export const assertOrderNumberIndex = async (
  prisma: CounterClient,
): Promise<{ index: string; seededCounter: boolean }> => {
  const index = await readOrderNumberIndex(prisma);
  const seededCounter = await seedOrderNumberCounter(prisma);
  return { index, seededCounter };
};

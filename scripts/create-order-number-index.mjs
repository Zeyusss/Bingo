// One number per order, and the sequence that hands the numbers out.
//
// `orders.orderNumber` is the label a buyer reads out on the phone - ORD-1042 - and two
// orders carrying one number is two people naming different orders with one word. The
// allocator (apps/order-service/src/utils/order-number.ts) cannot produce a duplicate by
// construction, but the column is also written by `backfill-order-numbers.mjs` and by
// anyone with a shell, so the guarantee that matters is the database's: a partial unique
// index over the rows that carry a number.
//
// Prisma cannot declare a partial index, so `prisma db push` never creates it, and a plain
// `@@unique` on the column is not the same guard: MongoDB indexes a missing field as null,
// so a plain unique index allows exactly one order without a number and every row written
// before the column existed has none. The filter is `{ $gt: "" }` for the reason
// `create-withdrawal-reference-index.mjs` records: BSON sorts null and a missing field below
// every string, so both are excluded, and `{ $type: "string" }` - which says the same thing
// more plainly - cannot be used because Prisma reads a `$`-prefixed key in a raw reply as a
// tagged value and `listIndexes` then throws on the index a boot check is meant to assert.
//
// This script also seeds `order_number_counter`, the one document the sequence lives in. The
// allocation runs INSIDE the checkout transaction, where a create racing another create is
// a duplicate key that aborts the transaction rather than a retryable write conflict, so the
// row has to exist before the first checkout. The order service asserts both at boot
// (apps/order-service/src/utils/order-number-index.ts) and refuses to start without them;
// this is the deploy step that puts them there.
//
//   node scripts/create-order-number-index.mjs            # create the index and seed the counter
//   node scripts/create-order-number-index.mjs --verify   # check only; exit 1 when either is missing
//
// `--verify` is what CI runs against its throwaway database, so "the index is there" is a
// fact a run establishes rather than a step a person believes they performed. Running the
// create twice is safe: an identical index is reported as existing, and the counter is only
// seeded when the row is absent.
import { PrismaClient } from "@prisma/client";
import { counterIsBehind, raiseLine, raiseOutcome, refusalOf } from "./lib/order-number-counter.js";

const COLLECTION = "orders";
const INDEX_NAME = "orders_one_number_per_order";
const COUNTER_COLLECTION = "order_number_counter";
const COUNTER_ID = "order_number";
// The same three constants as packages/utils/order-number.ts. Duplicated because this script
// runs on a bare `node` with no TypeScript transform; a spec pins them together
// (tests/unit/order-number-script-constants.spec.ts) so the two cannot drift apart silently.
const ORDER_NUMBER_PREFIX = "ORD";
const ORDER_NUMBER_START = 1001;

const VERIFY = process.argv.slice(2).includes("--verify");
const prisma = new PrismaClient();

const listIndexes = async (collection) => {
  try {
    const result = await prisma.$runCommandRaw({ listIndexes: collection });
    return result?.cursor?.firstBatch ?? [];
  } catch (error) {
    // A collection that has never been written has no indexes to list.
    if (String(error?.message ?? error).includes("ns does not exist")) return [];
    throw error;
  }
};

const carriesANumber = (filter) => {
  if (!filter || typeof filter !== "object") return false;
  const keys = Object.keys(filter);
  if (keys.length !== 1 || keys[0] !== "orderNumber") return false;
  const only = filter.orderNumber;
  if (!only || typeof only !== "object") return false;
  const operators = Object.keys(only);
  return operators.length === 1 && operators[0] === "$gt" && only.$gt === "";
};

// By shape, not by name, the same way the boot check matches it: a hand-written createIndex
// with another name is a correct database, and refusing it would stop a deploy over nothing.
const isOneNumberPerOrder = (index) => {
  if (index?.unique !== true || !index?.key) return false;
  if (index?.sparse === true) return false;
  const keyed = Object.keys(index.key);
  if (keyed.length !== 1 || keyed[0] !== "orderNumber") return false;
  if (Math.abs(Number(index.key.orderNumber)) !== 1) return false;
  return carriesANumber(index.partialFilterExpression);
};

const counterRow = async () => {
  const answer = await prisma.$runCommandRaw({
    find: COUNTER_COLLECTION,
    filter: { _id: COUNTER_ID },
    limit: 1,
  });
  return answer?.cursor?.firstBatch?.[0] ?? null;
};

const verify = async () => {
  const indexes = await listIndexes(COLLECTION);
  const found = indexes.find(isOneNumberPerOrder);
  const counter = await counterRow();
  const problems = [];
  if (!found) {
    const names = indexes.map((index) => index?.name).filter(Boolean).join(", ");
    problems.push(
      `orders has no partial unique index on (orderNumber) over the rows that carry a number - found ${names || "none"}`,
    );
  }
  if (!counter) {
    problems.push(`${COUNTER_COLLECTION}/${COUNTER_ID} is missing, so no checkout can be given a number`);
  }
  // A counter that exists but sits below the highest number already on an order is the same
  // outage as a missing one: the first checkout proposes a number an order carries, the index
  // refuses it, the increment rolls back, and every attempt after that stays stuck. The boot
  // check repairs it, so this is not a claim that the service cannot start - it is a claim that
  // a deploy which gets here with the counter behind refuses its first checkouts, and the
  // condition is one a run can see rather than a line a person has to notice.
  let highest = null;
  if (counter) {
    try {
      highest = await recoverSequence({ onlyReadable: true });
    } catch (error) {
      problems.push(
        `${COUNTER_COLLECTION}/${COUNTER_ID} was not compared with the orders: the highest number on an order could not be read (${String(error?.message ?? error)})`,
      );
    }
    const seq = Number(counter.seq);
    if (counterIsBehind(seq, highest)) {
      problems.push(
        `${COUNTER_COLLECTION}/${COUNTER_ID} reads ${Number.isSafeInteger(seq) ? seq : "a value that is not a number"} while the orders have reached ${highest}, so every checkout is refused by the index until it is raised`,
      );
    }
  }
  if (problems.length) {
    for (const problem of problems) console.error(`MISSING ${problem}`);
    console.error("");
    console.error("The order service refuses to start without both, and a counter behind the orders");
    console.error("refuses every checkout. This is the step that puts them there. Run:");
    console.error("node scripts/create-order-number-index.mjs");
    return 1;
  }
  console.log(
    `order number guard in place: ${String(found.name)} on orders, ${COUNTER_COLLECTION}/${COUNTER_ID} at ${Number(counter.seq)}`,
  );
  return 0;
};

const create = async () => {
  const before = await listIndexes(COLLECTION);
  const existing = before.find(isOneNumberPerOrder);
  if (existing) {
    console.log(`${String(existing.name)} is already present; nothing to create.`);
  } else {
    try {
      await prisma.$runCommandRaw({
        createIndexes: COLLECTION,
        indexes: [
          {
            key: { orderNumber: 1 },
            name: INDEX_NAME,
            unique: true,
            partialFilterExpression: { orderNumber: { $gt: "" } },
          },
        ],
      });
    } catch (error) {
      const message = String(error?.message ?? error);
      if (message.includes("E11000") || message.toLowerCase().includes("duplicate")) {
        // A duplicate number already in the data: the index cannot be built until a person
        // decides which order keeps it. Naming them is the difference between a fix and a
        // search, and deleting a row to make the build pass removes an order.
        console.error("Refused: two or more orders already carry the same number.");
        const groups = await prisma.$runCommandRaw({
          aggregate: COLLECTION,
          pipeline: [
            { $match: { orderNumber: { $gt: "" } } },
            { $group: { _id: "$orderNumber", n: { $sum: 1 }, ids: { $push: "$_id" } } },
            { $match: { n: { $gt: 1 } } },
            { $limit: 20 },
            { $project: { _id: 1, n: 1 } },
          ],
          cursor: {},
        });
        for (const group of groups?.cursor?.firstBatch ?? []) {
          console.error(`SHARED ${String(group?._id)} on ${group?.n} orders`);
        }
        console.error("");
        console.error("A duplicate number is two buyers naming one order. Decide which order keeps");
        console.error("the number before building the index; do not delete orders to make it build.");
        return 1;
      }
      throw error;
    }
  }

/**
 * Where the sequence has to resume: the highest NUMBER already on an order, or one below the
 * first number when no order carries one.
 *
 * Numerically, never over the label. Mongo compares strings, and "ORD-9999" sorts above
 * "ORD-10000" - a $max over the label answers 9999 on a database that has reached 10000, and
 * seeding there makes the next checkout collide with a number already in use.
 *
 * Fails closed on a label this platform did not write. Seeding over one is a guess, and a guess
 * here mints duplicates; a person decides which order keeps a hand-made number.
 */
const recoverSequence = async ({ onlyReadable = false } = {}) => {
  const answer = await prisma.$runCommandRaw({
    aggregate: 'orders',
    pipeline: [
      { $match: { orderNumber: { $gt: '' } } },
      {
        $project: {
          label: '$orderNumber',
          digits: { $arrayElemAt: [{ $split: ['$orderNumber', '-'] }, 1] },
          prefix: { $arrayElemAt: [{ $split: ['$orderNumber', '-'] }, 0] },
        },
      },
      {
        $project: {
          label: 1,
          seq: {
            $cond: [
              { $gte: [{ $convert: { input: '$digits', to: 'long', onError: null, onNull: null } }, ORDER_NUMBER_START] },
              { $convert: { input: '$digits', to: 'long', onError: null, onNull: null } },
              null,
            ],
          },
          // The whole label, not two slices: ORD-1001-extra and ORD-0001 are not numbers this
          // platform writes, and a prefix test accepts both.
          // `$label`, not `$orderNumber`: the projection above replaced the field, and a regex
          // against a field that no longer exists matches nothing.
          shaped: { $regexMatch: { input: '$label', regex: '^ORD-[1-9][0-9]*$' } },
        },
      },
      {
        $group: {
          _id: null,
          highest: { $max: { $cond: ['$shaped', '$seq', null] } },
          unreadable: { $sum: { $cond: [{ $and: ['$shaped', { $ne: ['$seq', null] }] }, 0, 1] } },
          unreadableSample: {
            $max: { $cond: [{ $and: ['$shaped', { $ne: ['$seq', null] }] }, null, '$label'] },
          },
        },
      },
    ],
    cursor: {},
  });
  const row = answer?.cursor?.firstBatch?.[0];
  if (Number(row?.unreadable ?? 0) > 0 && !onlyReadable) {
    throw new Error(
      `orders carry ${String(row?.unreadableSample)}, which is not a number this platform writes. Refusing to seed the sequence over it: decide which order keeps a hand-made number, or restore the counter from the backup that has it.`,
    );
  }
  const highest = row?.highest;
  if (highest === undefined || highest === null) return onlyReadable ? null : ORDER_NUMBER_START - 1;
  const value = Number(highest);
  if (!Number.isSafeInteger(value) || value < ORDER_NUMBER_START - 1) {
    throw new Error(
      `the highest number on an order reads ${String(highest)}, which is not a number this platform writes. Refusing to seed the sequence over it: restore the counter from the backup that has it.`,
    );
  }
  return value;
};

  // The counter, seeded before the first checkout rather than by it.
  //
  // Seeded from the orders, not from the start of the sequence. The boot check recovers the
  // counter from the highest number on an order, and it leaves an existing counter alone - so a
  // script that wrote 1000 over a populated database would put the sequence BELOW numbers that
  // are already in use, and every checkout after it would be refused by the index this script
  // just built. Both paths recover the same way, numerically: see recoverSequence.
  const counter = await counterRow();
  if (counter) {
    // Exists but behind is the same outage as missing: the first checkout proposes a number an
    // order already carries, the index refuses it, the increment rolls back, and every attempt
    // after that stays stuck. Raised to the high-water, never lowered.
    const highest = await recoverSequence({ onlyReadable: true });
    if (highest !== null && Number(counter.seq) < highest) {
      // The reply is read, because a refused update does not throw: Mongo answers ok: 1 with a
      // writeErrors entry and a count of zero, and the line below used to report a raise that
      // never happened over exactly the state that refuses every checkout. The claim is the one
      // the boot check makes (order-number-index.ts:304-312), where a miss is read rather than
      // assumed - and a miss here has two causes, so the row decides between them: another run
      // raised the counter between the read and this write, or the write did not land.
      const raised = await prisma.$runCommandRaw({
        update: COUNTER_COLLECTION,
        updates: [{ q: { _id: COUNTER_ID, seq: { $lt: highest } }, u: { $set: { seq: highest } } }],
      });
      const refusal = refusalOf(raised);
      if (refusal) {
        console.error(
          `The raise of ${COUNTER_COLLECTION}/${COUNTER_ID} to ${highest} was refused (code ${refusal.code}: ${refusal.errmsg}), so the counter is still behind the orders.`,
        );
        return verify();
      }
      const moved = Number(raised?.nModified ?? 0);
      const after = moved === 1 ? null : await counterRow();
      const { outcome, seq: landedAt } = raiseOutcome({ moved, highest, readBackSeq: after?.seq });
      if (outcome === "not-landed") {
        console.error(
          `${COUNTER_COLLECTION}/${COUNTER_ID} is still behind the orders: the raise to ${highest} matched no row and the counter ${Number.isSafeInteger(Number(after?.seq)) ? `reads ${Number(after.seq)}` : "could not be read back"}.`,
        );
        return verify();
      }
      // The sentence comes from the outcome, not from reaching this point: `raised` is work this
      // run did and `already-raised` is work another run did between the read and the write, and
      // one line for both told the deploy it had raised a counter it found already raised (row
      // 4327). The helper holds both sentences so a case can drive each one without a database.
      const line = raiseLine({
        outcome,
        collection: COUNTER_COLLECTION,
        id: COUNTER_ID,
        before: Number(counter.seq),
        landedAt,
        prefix: ORDER_NUMBER_PREFIX,
      });
      if (line) console.log(line);
    } else {
      console.log(`${COUNTER_COLLECTION}/${COUNTER_ID} already exists at ${Number(counter.seq)}; left alone.`);
    }
  } else {
    const recovered = await recoverSequence();
    await prisma.$runCommandRaw({
      insert: COUNTER_COLLECTION,
      documents: [{ _id: COUNTER_ID, seq: recovered }],
    });
    console.log(
      recovered === ORDER_NUMBER_START - 1
        ? `${COUNTER_COLLECTION}/${COUNTER_ID} seeded at ${ORDER_NUMBER_START - 1}: no order carries a number, so the first order is ${ORDER_NUMBER_PREFIX}-${ORDER_NUMBER_START}.`
        : `${COUNTER_COLLECTION}/${COUNTER_ID} seeded at ${recovered}, above the highest number already on an order; the next order is ${ORDER_NUMBER_PREFIX}-${recovered + 1}.`,
    );
  }

  // The reply said ok; the collection says whether it is there.
  return verify();
};

(VERIFY ? verify() : create())
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(error?.message ?? error);
    await prisma.$disconnect();
    process.exit(1);
  });

// One open case per order: the partial unique index Prisma cannot declare.
//
// order_cases.orderId is indexed but not unique, and helpRequestId is unique per
// request, not per order. A buyer who creates a second help request and opens a
// case inside the read-to-commit window of the first gets two open cases on one
// order: the older one is invisible to the buyer, still live in the admin queue
// and the auto-decision sweep, and the refund keys are per case so they do not
// dedupe each other.
//
// The filter is the two open statuses, so a decided or closed case leaves the
// index and a legitimate reopen returns to "open" and is covered again. Prisma
// cannot express a partial index, so this runs by hand as a deploy step:
//
//   node scripts/check-open-cases-per-order.mjs   # must exit 0 first
//   node scripts/create-open-case-index.mjs
//
// Creating it twice is safe: an identical index is reported as existing.
import { PrismaClient } from "@prisma/client";
import { sameIndex, definitionMismatchMessage, OPEN_CASE_INDEX } from "./lib/index-definition.js";

const INDEX_NAME = OPEN_CASE_INDEX.name;
const prisma = new PrismaClient();

// What is actually on the collection, read rather than inferred from a reply.
// Creating an index that exists answers ok:1 with no error, so a second run used
// to print "Created" again: idempotent in effect, a lie in the deploy log.
const listIndexes = async () => {
  try {
    const result = await prisma.$runCommandRaw({ listIndexes: "order_cases" });
    return result?.cursor?.firstBatch ?? [];
  } catch (error) {
    // A collection that has never been written has no indexes to list.
    if (String(error?.message ?? error).includes("ns does not exist")) return [];
    throw error;
  }
};

const main = async () => {
  // The shape is declared once, in scripts/lib/index-definition.js, because the boot check reads
  // the same one: a check comparing against its own copy is how an index of the right name with
  // the wrong filter passes as the guard.
  const wanted = OPEN_CASE_INDEX;
  const present = (await listIndexes()).find((index) => String(index?.name ?? "") === INDEX_NAME);
  if (present) {
    // The name is not the guard. An index of this name with another predicate is the case this
    // script used to report as done, and the collection was left without the constraint.
    if (!sameIndex(present, wanted)) {
      console.error(definitionMismatchMessage("order_cases", wanted, present));
      return 1;
    }
    console.log(`${INDEX_NAME} is already present, and it is the index this script builds; nothing to do.`);
    return 0;
  }

  try {
    await prisma.$runCommandRaw({
      createIndexes: "order_cases",
      indexes: [
        wanted,
      ],
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    if (message.includes("E11000") || message.toLowerCase().includes("duplicate")) {
      console.error("Refused: an order already holds more than one open case.");
      console.error("Run node scripts/check-open-cases-per-order.mjs, close all but one case on each order it lists, then run this again.");
      return 1;
    }
    throw error;
  }

  // The reply said ok; the collection says whether it is there.
  if (!(await listIndexes()).some((index) => String(index?.name ?? "") === INDEX_NAME)) {
    console.error(`${INDEX_NAME} is not on order_cases after the create. Check the server log before deploying.`);
    return 1;
  }
  console.log(`Created ${INDEX_NAME}: one order can hold one open case.`);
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

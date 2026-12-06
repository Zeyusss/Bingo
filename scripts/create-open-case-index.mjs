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

const INDEX_NAME = "order_cases_one_open_per_order";
const prisma = new PrismaClient();

const main = async () => {
  try {
    await prisma.$runCommandRaw({
      createIndexes: "order_cases",
      indexes: [
        {
          key: { orderId: 1 },
          name: INDEX_NAME,
          unique: true,
          partialFilterExpression: { status: { $in: ["open", "awaiting_seller"] } },
        },
      ],
    });
    console.log(`Created ${INDEX_NAME}: one order can hold one open case.`);
  } catch (error) {
    const message = String(error?.message ?? error);
    if (message.includes("already exists")) {
      console.log(`${INDEX_NAME} already exists; nothing to do.`);
      return 0;
    }
    if (message.includes("E11000") || message.toLowerCase().includes("duplicate")) {
      console.error("Refused: an order already holds more than one open case.");
      console.error("Run node scripts/check-open-cases-per-order.mjs, close all but one case on each order it lists, then run this again.");
      return 1;
    }
    throw error;
  }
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

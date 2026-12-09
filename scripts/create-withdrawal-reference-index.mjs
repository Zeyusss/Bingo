// One rail transfer per request: the partial unique index Prisma cannot declare.
//
// `withdrawal_requests.payoutReference` holds the rail's own transaction id, typed by the
// admin from the rail's confirmation. Nothing looks a request up by it, so without an index
// the same id can land on two approved requests of one shop: both rows read paid, the ledger
// carries two debits, the seller received one transfer, and nothing anywhere can tell that
// from a shop that was paid twice.
//
// The filter is the rows that carry a reference, because MongoDB indexes a missing field as
// null and a plain unique index would then allow one unpaid request per shop and refuse the
// second (`@@unique([shopId, payoutReference])` measured on a real server: E11000 on the
// second pending row). Prisma cannot express a partial index, so this runs by hand as a
// deploy step, after the push:
//
//   node scripts/check-shared-payout-references.mjs   # must exit 0 first
//   node scripts/create-withdrawal-reference-index.mjs
//
// Creating it twice is safe: an identical index is reported as existing. `prisma db push`
// does not drop it on a later deploy (measured: a push that finds the schema in sync leaves
// an index it does not declare in place), but a deploy that runs this script again costs
// nothing.
import { PrismaClient } from "@prisma/client";

const INDEX_NAME = "withdrawal_requests_one_reference_per_shop";
const prisma = new PrismaClient();

// What is actually on the collection, read rather than inferred from a reply: creating an
// index that exists answers ok:1 with no error, so a second run would print "Created" again.
const indexNames = async () => {
  try {
    const result = await prisma.$runCommandRaw({ listIndexes: "withdrawal_requests" });
    return (result?.cursor?.firstBatch ?? []).map((index) => String(index?.name ?? ""));
  } catch (error) {
    // A collection that has never been written has no indexes to list.
    if (String(error?.message ?? error).includes("ns does not exist")) return [];
    throw error;
  }
};

const main = async () => {
  if ((await indexNames()).includes(INDEX_NAME)) {
    console.log(`${INDEX_NAME} is already present; nothing to do.`);
    return 0;
  }

  try {
    await prisma.$runCommandRaw({
      createIndexes: "withdrawal_requests",
      indexes: [
        {
          key: { shopId: 1, payoutReference: 1 },
          name: INDEX_NAME,
          unique: true,
          // Only the rows that carry a reference: BSON sorts a missing field and a null below
          // every string, so `$gt: ""` excludes both and a shop's unpaid requests do not
          // collide on one key. Not `$type: "string"`, which says the same thing and breaks the
          // boot check: Prisma reads a `$`-prefixed key in a raw reply as a tagged value, so
          // listIndexes throws "Unknown tagged value" on the index it is meant to assert.
          partialFilterExpression: { payoutReference: { $gt: "" } },
        },
      ],
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    if (message.includes("E11000") || message.toLowerCase().includes("duplicate")) {
      console.error("Refused: one shop already has two requests carrying the same rail reference.");
      console.error("Run node scripts/check-shared-payout-references.mjs. Each group it lists is one");
      console.error("transfer recorded on two requests: a person decides which request the transfer");
      console.error("paid, because deleting a row removes the record of money that moved.");
      return 1;
    }
    throw error;
  }

  // The reply said ok; the collection says whether it is there.
  if (!(await indexNames()).includes(INDEX_NAME)) {
    console.error(`${INDEX_NAME} is not on withdrawal_requests after the create. Check the server log before deploying.`);
    return 1;
  }
  console.log(`Created ${INDEX_NAME}: one rail transfer can be recorded on one request per shop.`);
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

// Does any shop already have two requests carrying one rail reference?
//
// The partial unique index on (shopId, payoutReference) cannot build over duplicates, and a
// refused build leaves the release half applied (DEPLOY.md). So this runs first and lists
// every group that would block it, with the rows a person needs to decide by hand.
//
// A duplicate here is money, not formatting: either one transfer was recorded on two
// requests, or two requests name one transfer that covered both. Which of those it is decides
// whether the shop was paid once or twice, so nothing is deleted or merged by this script.
//
//   node scripts/check-shared-payout-references.mjs
//
// Exit 0: the index will build. Exit 1: it will not, and the groups are printed.
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/**
 * An id from an aggregate reply, as the hex string the rows and the queries use.
 *
 * `$group` echoes whatever the documents hold, and a raw reply does not always carry a
 * live ObjectId: a plain object with no toString renders as "[object Object]", which then
 * fails as a filter and hides the rows this script exists to print. Measured on a real
 * server, not assumed.
 */
const asId = (value) => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value.toHexString === "function") return value.toHexString();
  if (typeof value.$oid === "string") return value.$oid;
  return String(value);
};

const main = async () => {
  let groups;
  try {
    const answer = await prisma.$runCommandRaw({
      aggregate: "withdrawal_requests",
      pipeline: [
        // Only rows that carry a reference: that is exactly what the index covers (a missing
        // field and a null sort below every string), so a shop full of unpaid requests is not
        // reported as a problem.
        { $match: { payoutReference: { $gt: "" } } },
        {
          $group: {
            _id: { shopId: "$shopId", payoutReference: "$payoutReference" },
            n: { $sum: 1 },
          },
        },
        { $match: { n: { $gt: 1 } } },
        { $limit: 200 },
      ],
      cursor: {},
    });
    // An unreadable answer is not an empty one: `?? []` here reported a database it never
    // read as a collection with nothing to repair.
    const batch = answer?.cursor?.firstBatch;
    if (answer?.ok !== 1 || !Array.isArray(batch)) {
      throw new Error("the aggregate did not answer with { cursor: { firstBatch: [] }, ok: 1 }");
    }
    groups = batch;
  } catch (error) {
    if (String(error?.message ?? error).includes("ns does not exist")) {
      console.log("withdrawal_requests has never been written; the index will build.");
      return 0;
    }
    throw error;
  }

  if (groups.length === 0) {
    console.log("No shop carries one rail reference on two requests; the index will build.");
    return 0;
  }

  for (const group of groups) {
    const { shopId, payoutReference } = group._id;
    const shop = asId(shopId);
    const reference = asId(payoutReference);
    console.log(`\nSHARED ${reference} on shop ${shop} (${group.n} requests):`);
    // The group is what this run exists to print, so a read that fails still leaves the
    // group on screen and the exit at 1: a person told which reference and which shop can
    // look the rows up themselves, and a bare Prisma error tells them nothing.
    let rows = [];
    try {
      rows = await prisma.withdrawal_requests.findMany({
        where: { shopId: shop, payoutReference: reference },
        select: {
          id: true,
          status: true,
          amountMinor: true,
          settledMinor: true,
          payoutAt: true,
          requestedAt: true,
        },
        orderBy: { requestedAt: "asc" },
      });
    } catch (error) {
      // Prisma's message is several lines with the reason below the header, so it goes on
      // one line: the person reading a refused deploy needs the reason, not the shape.
      const reason = String(error?.message ?? error).split("\n").map((l) => l.trim()).filter(Boolean).join(" | ");
      console.log(`  the rows could not be read (${reason.slice(0, 400) || "no reason given"})`);
      console.log("  read them by hand with this filter: shopId, payoutReference, status, amountMinor, payoutAt");
      continue;
    }
    for (const row of rows) {
      console.log(
        `  ${row.id}  status=${row.status}  asked=${row.amountMinor}  settled=${row.settledMinor ?? "-"}` +
          `  paidAt=${row.payoutAt ? row.payoutAt.toISOString() : "-"}  requestedAt=${row.requestedAt ? row.requestedAt.toISOString() : "-"}`,
      );
    }
  }
  console.log(
    "\nEach group is one transfer recorded on two requests. Check the rail for the transfer, then" +
      "\nkeep the row it actually paid and correct the other one by hand: its reference is wrong or" +
      "\nthat request was never paid. Deleting a row removes the record of money that moved.",
  );
  return 1;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(`the check could not read the database: ${String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error)}`);
    console.error("This is not a clean answer and not a list of shops: nothing was measured.");
    await prisma.$disconnect();
    process.exit(2);
  });

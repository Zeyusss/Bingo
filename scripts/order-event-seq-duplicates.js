#!/usr/bin/env node
// Read-only scan: does any order's log already hold two events at the same seq?
//
// Nothing in the database refuses a duplicate seq on order_events. The writer derives seq from the
// order's version, and on a row whose version stored BSON null that derivation can take a number the
// log already holds - the insert succeeds and the log reads [1, 1]. Every reader that folds the log
// with `orderBy seq desc take 1` then picks between two rows at the same number.
//
// The fix is a unique compound index on (orderId, seq), and an index cannot be added over data that
// already breaks it: the build fails, or worse, a deploy that runs it blocks. So the index goes in
// only after this scan comes back clean, and this script is the scan. It writes nothing.
//
// Usage:
//   node scripts/order-event-seq-duplicates.js            # exits 0 when clean
//   node scripts/order-event-seq-duplicates.js --json     # machine-readable
//
// Exit codes, and the difference between the last two is the point:
//   0  the scan ran and found no duplicates
//   1  the scan ran and found duplicates, listed on stdout
//   2  the scan could not be read - no connection, an unreadable reply, no collection. This is NOT
//      "clean": a run that measured nothing has not established that anything is unique, and a gate
//      that answers 0 for it would report a database it never read.

const { PrismaClient } = require("@prisma/client");

/**
 * The aggregation, as a function so a case can pin it: group the log by the pair the index would
 * cover, and keep only the pairs holding more than one row.
 *
 * The ids travel with each group because the operator's next question is always which rows to look
 * at, and a count without ids sends them back to the collection to find them.
 */
const CAP = 100;

const seqDuplicatePipeline = () => [
  {
    $group: {
      _id: { orderId: "$orderId", seq: "$seq" },
      count: { $sum: 1 },
      ids: { $push: "$_id" },
      kinds: { $push: "$kind" },
    },
  },
  { $match: { count: { $gt: 1 } } },
  { $sort: { count: -1, "_id.orderId": 1, "_id.seq": 1 } },
  { $limit: CAP },
];

/**
 * Read the aggregate's answer.
 *
 * The reply shape is Mongo's: `{ cursor: { firstBatch: [...] }, ok: 1 }`. Anything else is a scan
 * that could not be read rather than a scan that found nothing - the two are the same object to a
 * caller that only checks `.length`, which is how a broken check reports a clean database.
 */
const classifySeqScan = (reply) => {
  const batch = reply?.cursor?.firstBatch;
  if (reply?.ok !== 1 || !Array.isArray(batch)) {
    return {
      status: "unreadable",
      detail: "the aggregate did not answer with { cursor: { firstBatch: [] }, ok: 1 }",
    };
  }
  const duplicates = batch
    .map((row) => ({
      orderId: String(row?._id?.orderId ?? ""),
      seq: Number(row?._id?.seq),
      count: Number(row?.count ?? 0),
      ids: Array.isArray(row?.ids) ? row.ids.map((id) => String(id)) : [],
      kinds: Array.isArray(row?.kinds) ? row.kinds.map((kind) => String(kind)) : [],
    }))
    .filter((row) => row.orderId !== "" && Number.isFinite(row.seq) && row.count > 1);
  // A full batch means the aggregation stopped at the cap, so the list is a work list that may not be
  // finished. Saying so is the difference between "these are the pairs" and "these are the first
  // hundred pairs" - the first reads as a finished answer to an operator who then builds an index.
  const capped = batch.length >= CAP;
  return { status: duplicates.length > 0 ? "duplicates" : "clean", duplicates, capped };
};

const run = async (client) => {
  const reply = await client.$runCommandRaw({
    aggregate: "order_events",
    pipeline: seqDuplicatePipeline(),
    cursor: {},
  });
  return classifySeqScan(reply);
};

/**
 * Run the scan and answer the exit code, rather than setting it.
 *
 * The code is the whole contract of a pre-deploy gate - 0 builds, 1 does not, 2 could not tell - and a
 * function that sets `process.exitCode` as a side effect cannot be asserted by a case, which is how a
 * gate ends up with its two failure arms swapped and every test still green. The wrapper below is the
 * only place that touches the process.
 */
const main = async (client, argv = process.argv) => {
  const asJson = argv.includes("--json");
  let result;
  try {
    result = await run(client);
  } catch (error) {
    console.error(`order-event seq scan could not run: ${error?.message ?? error}`);
    return 2;
  }

  if (asJson) console.log(JSON.stringify(result, null, 2));

  if (result.status === "unreadable") {
    console.error(`order-event seq scan: ${result.detail}`);
    return 2;
  }
  if (result.status === "clean") {
    if (!asJson) console.log("order-event seq scan: no duplicate (orderId, seq) pairs - the unique index can be built.");
    return 0;
  }
  if (!asJson) {
    const head = result.capped
      ? `order-event seq scan: at least ${result.duplicates.length} duplicate (orderId, seq) pair(s), capped at ${CAP} - there may be more:`
      : `order-event seq scan: ${result.duplicates.length} duplicate (orderId, seq) pair(s):`;
    console.log(head);
    for (const row of result.duplicates) {
      console.log(`  order ${row.orderId} seq ${row.seq} x${row.count}  ids ${row.ids.join(", ")}  kinds ${row.kinds.join(", ")}`);
    }
    console.log(
      result.capped
        ? "Do not build the unique index over this. The pairs above are the first hundred; repair them and run the scan again before anything is built."
        : "Do not build the unique index over this. The pairs above are the logs that would refuse it.",
    );
  }
  return 1;
};

if (require.main === module) {
  const client = new PrismaClient();
  main(client)
    .then((code) => {
      process.exitCode = code;
    })
    .finally(() => client.$disconnect().catch(() => {}));
}

module.exports = { seqDuplicatePipeline, classifySeqScan, run, main, CAP };

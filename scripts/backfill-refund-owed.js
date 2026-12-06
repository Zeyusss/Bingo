#!/usr/bin/env node
// One-time backfill: every refund that needs a person gets refundOwedMinor.
//
// The refund queue shows what a person still has to send. It reads that from
// refundOwedMinor, which only started being written when the queue shipped, so
// every order already waiting in the queue had it null - and the screen's
// fallback cannot tell "nothing was sent" from "the whole total is recorded as a
// reservation", because every path that commits a refund writes the whole total
// into refundedMinor.
//
// The job also wrote 0 on rows where the reservation was the only thing on the
// order, so 0 counts as missing here too: on a queued row, zero is a value the
// old arithmetic produced, not a fact about the money.
//
// So the rows that predate the field, and the rows it was mis-written on, are
// filled in here:
//   - manual: the order total, in minor units. Nothing has been sent: a "manual"
//     refund is one the provider refused or one that has to be sent by hand.
//   - manual_pending: the case's own decision amount, which is what the person
//     has to send. Falls back to the order total when the case or its amount
//     cannot be found, and says so in the log.
//
// Usage:
//   node scripts/backfill-refund-owed.js --dry-run   # report only
//   node scripts/backfill-refund-owed.js             # write
//
// Safe to run more than once: it only touches rows whose refundOwedMinor is
// absent or 0, and it never overwrites an amount that is already recorded.

const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();
const dryRun = process.argv.includes("--dry-run");

const minor = (total) => Math.round(Number(total ?? 0) * 100);

const main = async () => {
  const rows = await prisma.orders.findMany({
    where: {
      isDeleted: false,
      refundStatus: { in: ["manual", "manual_pending"] },
      OR: [
        { refundOwedMinor: null },
        { refundOwedMinor: { isSet: false } },
        // The arithmetic the job used to run wrote 0 on rows that owed the whole
        // order. A queued row with nothing sent and nothing owed cannot be told
        // apart from that by its status alone, so 0 is repaired too.
        { refundOwedMinor: 0 },
      ],
    },
    select: {
      id: true,
      total: true,
      refundStatus: true,
      openCaseId: true,
    },
  });

  console.log(
    `${rows.length} order(s) waiting on a person with no recorded amount owed${dryRun ? " (dry run)" : ""}`,
  );

  let written = 0;
  let skipped = 0;

  for (const order of rows) {
    let owedMinor = minor(order.total);
    let source = "the order total";

    if (order.refundStatus === "manual_pending") {
      // The case's decision amount is what this person has to send.
      const orderCase = await prisma.order_cases.findFirst({
        where: { orderId: order.id },
        orderBy: { updatedAt: "desc" },
        select: { decisionAmountMinor: true, id: true },
      });
      const decided = Math.round(Number(orderCase?.decisionAmountMinor ?? 0));
      if (decided > 0) {
        owedMinor = decided;
        source = `case ${orderCase.id}'s decision amount`;
      } else {
        console.log(
          `  ! order ${order.id} is manual_pending but its case has no decision amount; using the order total`,
        );
      }
    }

    if (!Number.isFinite(owedMinor) || owedMinor < 0) {
      console.log(`  - order ${order.id} skipped: its total is not a usable amount`);
      skipped += 1;
      continue;
    }

    console.log(`  ${order.id} (${order.refundStatus}) -> ${owedMinor} minor units, from ${source}`);
    if (dryRun) continue;

    // Guarded on the field still being absent, so a second run - or a person
    // settling while this runs - is never overwritten.
    const result = await prisma.orders.updateMany({
      where: {
        id: order.id,
        // Guarded on the value still being one this script is here to repair, so
        // a second run - or a person settling while it runs - is never overwritten.
        OR: [
          { refundOwedMinor: null },
          { refundOwedMinor: { isSet: false } },
          { refundOwedMinor: 0 },
        ],
      },
      data: { refundOwedMinor: owedMinor },
    });
    written += result.count;
  }

  console.log(
    `${dryRun ? "would write" : "wrote"} ${dryRun ? rows.length - skipped : written}, skipped ${skipped}`,
  );
};

main()
  .catch((error) => {
    console.error("backfill-refund-owed failed:", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

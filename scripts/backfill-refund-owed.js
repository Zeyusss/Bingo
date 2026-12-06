#!/usr/bin/env node
// One-time backfill: every refund that needs a person gets refundOwedMinor.
//
// The refund queue shows what a person still has to send. It reads that from
// refundOwedMinor, which only started being written when the queue shipped, so
// the orders already waiting in the queue had it null. The screen's fallback
// cannot tell "nothing was sent" from "the whole total is recorded as a
// reservation", because every path that commits a refund writes the whole total
// into refundedMinor.
//
// The job also wrote 0 on rows where the reservation was the only thing on the
// order, so 0 counts as missing here too: on a queued row, zero is a value the
// old arithmetic produced, not a fact about the money.
//
// What it writes:
//   - manual: the order total, in minor units.
//   - manual_pending: the decision amount of the case that owns the refund
//     (openCaseId first), then any case on the order that carries a decision
//     amount, and only then the order total.
//   - manual_pending whose case is already manual_settled: the order is finished
//     (flipped to refunded) instead of priced. Settling only started writing the
//     order recently, so those rows are still manual_pending with the money
//     already paid; an amount beside them is one click from paying twice.
//
// Usage:
//   node scripts/backfill-refund-owed.js             # report only (the default)
//   node scripts/backfill-refund-owed.js --apply     # write
//
// --dry-run is accepted as an alias for the default. A script that rewrites the
// amounts on refunds does not write because someone ran it to look.
//
// Safe to run more than once: it only touches rows whose refundOwedMinor is
// absent or 0, it never overwrites an amount that is already recorded, and its
// writes are guarded on the order still being a queued row, so a refund settled
// while it runs is never priced afterwards.

const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();
const dryRun = !process.argv.includes("--apply");

const minor = (total) => Math.round(Number(total ?? 0) * 100);
const QUEUED = ["manual", "manual_pending"];

const caseById = (id) =>
  id
    ? prisma.order_cases.findUnique({
        where: { id },
        select: { id: true, decisionAmountMinor: true, refundStatus: true },
      })
    : Promise.resolve(null);

const main = async () => {
  const rows = await prisma.orders.findMany({
    where: {
      // Both arms, for the same reason the queue read needs both: Prisma on Mongo
      // matches neither false nor not-true against an order with no isDeleted
      // value, and an order written without the field is one this must price.
      AND: [{ OR: [{ isDeleted: false }, { isDeleted: { isSet: false } }] }],
      refundStatus: { in: QUEUED },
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
    `${rows.length} order(s) waiting on a person with no recorded amount owed${dryRun ? " (report only)" : ""}`,
  );

  let written = 0;
  let skipped = 0;

  for (const order of rows) {
    // The case that owns this refund, when the order still points at one.
    const owner = await caseById(order.openCaseId);

    if (order.refundStatus === "manual_pending") {
      // The money was already paid by hand before the order recorded it. Finish
      // the order instead of pricing it.
      const settled =
        owner?.refundStatus === "manual_settled"
          ? owner
          : await prisma.order_cases.findFirst({
              where: { orderId: order.id, refundStatus: "manual_settled" },
              orderBy: { updatedAt: "desc" },
              select: { id: true },
            });
      if (settled) {
        console.log(`  ${order.id} (manual_pending) -> refunded: case ${settled.id} is already settled`);
        if (!dryRun) {
          const closed = await prisma.orders.updateMany({
            where: { id: order.id, refundStatus: "manual_pending" },
            data: { refundStatus: "refunded", refundOwedMinor: null, refundNote: null },
          });
          written += closed.count;
        }
        continue;
      }
    }

    let owedMinor = null;
    let source = null;

    if (order.refundStatus === "manual_pending") {
      // The case that owns the refund, then any case on the order that actually
      // carries a decision amount. Taking the newest case by updatedAt priced
      // from a case with no decision at all.
      const ownerAmount = Math.round(Number(owner?.decisionAmountMinor ?? 0));
      if (ownerAmount > 0) {
        owedMinor = ownerAmount;
        source = `case ${owner.id}'s decision amount`;
      } else {
        const decided = await prisma.order_cases.findFirst({
          where: { orderId: order.id, decisionAmountMinor: { gt: 0 } },
          orderBy: { updatedAt: "desc" },
          select: { id: true, decisionAmountMinor: true },
        });
        if (decided) {
          owedMinor = Math.round(Number(decided.decisionAmountMinor));
          source = `case ${decided.id}'s decision amount`;
        }
      }
    }

    if (owedMinor === null) {
      owedMinor = minor(order.total);
      source = "the order total, which may not account for a partial refund";
    }

    if (!Number.isFinite(owedMinor) || owedMinor <= 0) {
      // Nothing to write on a row with no amount: it stays for a person to price,
      // and rewriting it on every run would be noise.
      console.log(`  - ${order.id} (${order.refundStatus}) skipped: its recorded amount is ${owedMinor}`);
      skipped += 1;
      continue;
    }

    console.log(`  ${order.id} (${order.refundStatus}) -> ${owedMinor} minor units, from ${source}`);
    if (dryRun) continue;

    const result = await prisma.orders.updateMany({
      where: {
        id: order.id,
        // Still a queued row: the settle route writes refundOwedMinor null, and
        // without this a refund settled between the read and this write would be
        // priced again afterwards.
        refundStatus: { in: QUEUED },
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

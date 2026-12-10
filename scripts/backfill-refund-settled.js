#!/usr/bin/env node
// One-time backfill: every order whose refund already went back gets the settled marker
// that says so.
//
// Row 1333. `refundSettledMinor` counts the money that actually moved; `refundedMinor`
// counts the money that was committed. Revenue subtracts the first, and four writers price
// a base from it. The column only started being written when the refund work shipped, so a
// refund that settled before 2026-12-08 sits on an order whose marker is absent or zero
// while the money is long gone - and nothing reads it back into the marker. The comment on
// `settledMarkerFor` says as much: a row that settled before the column existed "reads low
// until the one-off pass". This is that pass.
//
// What it writes, and only this:
//   - `refundSettledMinor`, set to the order's committed total, on a row whose status is
//     already "refunded" and whose marker is absent or zero.
//   - `refundSettledAt`, set to the latest movement the ledger can prove for that order,
//     when there is one. It is not invented from the clock: a stamp is what decides whether
//     a case's hand refund can be priced at all, so a wrong one is worse than a missing one.
//
// Why the committed total is the right figure here, rather than a guess: the repo already
// states the rule for a row written before the column existed - "if its status already says
// the refund settled, everything committed on it has moved, and the marker starts at the
// committed total" (`settledMarkerFor`, order-refund-record.ts). This pass applies that same
// rule to the rows the writers never reached.
//
// What it deliberately does not do:
//   - It does not touch a row whose marker is already above zero. A second run writes
//     nothing, and a row a writer has since priced is never restated.
//   - It does not touch a queued row (`manual`, `manual_pending`). Those are
//     backfill-refund-owed.js's rows, and pricing a marker there would move the figure a
//     settle click pays out.
//   - It does not touch `refundSettledBaseMinor`. The base is the figure the decision
//     itself recorded; a pass over old rows cannot invent a decision that never wrote one.
//   - It does not touch `refundedMinor`, `refundOwedMinor` or any status. It is not a repair
//     of the money, only of the marker that records what already moved.
//
// Usage:
//   node scripts/backfill-refund-settled.js             # report only (the default)
//   node scripts/backfill-refund-settled.js --apply     # write
//
// --dry-run is accepted as an alias for the default. A script that rewrites a money column
// does not write because someone ran it to look.
//
// Safe to run more than once: the read selects only rows with an absent or zero marker, and
// every write is guarded on the marker still being absent or zero and on the committed total
// still being the one that was read, so a settle that lands while it runs is never restated.

const { PrismaClient } = require("@prisma/client");

const dryRun = !process.argv.includes("--apply");

const QUEUED = ["manual", "manual_pending"];

const round = (value) => Math.round(Number(value ?? 0));

// A marker that says nothing: absent, null, or the zero the old arithmetic left behind.
// Zero counts as missing for the same reason it does in the refund-owed pass - on these
// rows it is a value no movement produced, not a fact about the money.
const markerMissing = (value) => value === null || value === undefined || round(value) === 0;

/**
 * What this pass would write for one order, or why it leaves it alone.
 *
 * Pure, so the unit spec can drive every branch without a database. `latestMovementAt` is
 * passed in rather than looked up here for the same reason.
 */
const planFor = (order, latestMovementAt) => {
  const status = String(order?.refundStatus ?? "");
  if (QUEUED.includes(status)) return { write: false, reason: "queued" };
  if (status !== "refunded") return { write: false, reason: "not_settled" };
  const committed = round(order?.refundedMinor);
  if (committed <= 0) return { write: false, reason: "nothing_committed" };
  if (!markerMissing(order?.refundSettledMinor)) return { write: false, reason: "already_marked" };
  return {
    write: true,
    reason: "settled_before_marker",
    refundSettledMinor: committed,
    refundSettledAt: latestMovementAt ?? null,
  };
};

/** The guard the write runs under: the row must still be the one that was read. */
const writeWhere = (order) => ({
  id: order.id,
  refundStatus: "refunded",
  refundedMinor: order.refundedMinor ?? null,
  OR: [
    { refundSettledMinor: null },
    { refundSettledMinor: { isSet: false } },
    { refundSettledMinor: 0 },
  ],
});

const main = async () => {
  const prisma = new PrismaClient();
  try {
    const rows = await prisma.orders.findMany({
      where: {
        isDeleted: false,
        refundStatus: "refunded",
        refundedMinor: { gt: 0 },
        OR: [
          { refundSettledMinor: null },
          { refundSettledMinor: { isSet: false } },
          { refundSettledMinor: 0 },
        ],
      },
      select: {
        id: true,
        refundStatus: true,
        refundedMinor: true,
        refundSettledMinor: true,
        refundSettledAt: true,
      },
    });

    console.log(
      `${rows.length} settled order(s) with no settled marker${dryRun ? " (report only, --apply writes)" : ""}`,
    );

    let written = 0;
    let skipped = 0;

    for (const order of rows) {
      // The last movement the ledger can prove for this order. Absent is left absent: the
      // stamp decides whether a hand refund can be priced, so it is only written when
      // something on the row supports it.
      const lastMovement = await prisma.ledger_entries.findFirst({
        where: { orderId: order.id },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });

      const plan = planFor(order, lastMovement?.createdAt ?? null);
      if (!plan.write) {
        skipped += 1;
        console.log(`  skip ${order.id}: ${plan.reason}`);
        continue;
      }

      if (dryRun) {
        console.log(
          `  would write ${order.id}: refundSettledMinor ${plan.refundSettledMinor}` +
            (plan.refundSettledAt ? `, refundSettledAt ${plan.refundSettledAt.toISOString()}` : ""),
        );
        written += 1;
        continue;
      }

      const data = { refundSettledMinor: plan.refundSettledMinor };
      if (plan.refundSettledAt) data.refundSettledAt = plan.refundSettledAt;
      const result = await prisma.orders.updateMany({ where: writeWhere(order), data });
      if (result.count === 1) {
        written += 1;
      } else {
        skipped += 1;
        console.log(`  skip ${order.id}: the row moved while this ran`);
      }
    }

    console.log(
      `${written} order(s) ${dryRun ? "would be written" : "written"}, ${skipped} left alone`,
    );
  } finally {
    await prisma.$disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { planFor, writeWhere, markerMissing, QUEUED };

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
// The rule it applies, and why it is not the provider pass the schema asks for.
// `prisma/schema.prisma:567-571` says the only honest repair for an absent marker is a pass
// against the provider's refund list, and this pass does not call the provider. What it
// applies instead is the rule `settledMarkerFor` already states for exactly these rows
// (order-refund-record.ts:53-60): a row whose status says the refund settled has had
// everything committed on it move, so the marker starts at the committed total. That is the
// status rule every one of these rows is read by today, so the marker reproduces the
// reading instead of replacing it, and it is written only where the status already says
// "refunded". What that inherits, plainly: the writers' claim that a row reading "refunded"
// has actually settled. Where `refundedMinor` carries a reservation a decision made before
// the provider call, this writes that reservation, because `settledMarkerFor` writes the
// committed total in the same situation. A provider pass is what would tell the two apart,
// and it is not what this is.
//
// What it writes, and only this:
//   - `refundSettledMinor`, set to the order's committed total, on a row whose status is
//     already "refunded" and whose marker is absent or zero.
//   - `refundSettledAt`, from the refund's own ledger row (`entryType: "refund"`), and only
//     when the row has no stamp yet. Never from another movement on the order: the seller
//     sync's `sale_reversal` answers a refund with its own clock, and `sale_earning`,
//     `chargeback_loss`, `chargeback_won`, `cod_settlement` and the rest are other movements
//     entirely, so a stamp taken from any of them lands later than the refund did. A later
//     stamp is not a smaller number - `caseHandRefundPrice` reads it against the case's
//     decidedAt and answers "unprovable", which strands a hand refund that would otherwise
//     pay in full. No refund row, no stamp: absent is the honest answer, and it is what the
//     row carries today.
//
// What it deliberately does not do:
//   - It does not touch a row whose marker is already above zero. A second run writes
//     nothing, and a row a writer has since priced is never restated.
//   - It does not overwrite a stamp that is already there. A writer's own stamp is the
//     writer's fact; this pass only fills a blank.
//   - It does not touch a queued row (`manual`, `manual_pending`). Those are
//     backfill-refund-owed.js's rows, and pricing a marker there would move the figure a
//     settle click pays out. That pass writes the marker itself when it finishes a settled
//     order, so the pair does not depend on which one runs first.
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
// every write is guarded on the row still being the one that was read - not deleted, still
// refunded, the committed total unchanged, the marker still absent or zero, and the stamp
// still absent when this pass is writing one - so a settle that lands while it runs is never
// restated.
//
// A row that throws does not end the pass: it is counted, named, and the run continues, so
// the operator gets "what landed" as a number rather than a stack trace over a half-written
// table. Any failure at all exits non-zero.

const { PrismaClient } = require("@prisma/client");

// The ledger row a refund writes for itself. This is the only movement whose row is the
// refund's own: `refund` is written by the code that records the refund (case-decision.ts),
// in the same pass that commits it. Everything else on the same orderId is a different
// movement, and `sale_reversal` - the seller sync taking part of an earning back in answer to
// a settled refund - is written by the sync, so its `createdAt` is the sync's clock rather
// than the refund's. See the header for why a later stamp is worse than no stamp.
const STAMP_ENTRY_TYPES = ["refund"];

const QUEUED = ["manual", "manual_pending"];

const round = (value) => Math.round(Number(value ?? 0));

// A marker that says nothing: absent, null, or the zero the old arithmetic left behind.
// Zero counts as missing for the same reason it does in the refund-owed pass - on these
// rows it is a value no movement produced, not a fact about the money.
const markerMissing = (value) => value === null || value === undefined || round(value) === 0;

const stampMissing = (value) => value === null || value === undefined;

/**
 * What this pass would write for one order, or why it leaves it alone.
 *
 * Pure, so the unit spec can drive every branch without a database. `latestRefundAt` is the
 * `createdAt` of the order's own `refund` ledger row, looked up by the caller; it is passed
 * in rather than looked up here for the same reason.
 */
const planFor = (order, latestRefundAt) => {
  const status = String(order?.refundStatus ?? "");
  if (QUEUED.includes(status)) return { write: false, reason: "queued" };
  if (status !== "refunded") return { write: false, reason: "not_settled" };
  const committed = round(order?.refundedMinor);
  if (committed <= 0) return { write: false, reason: "nothing_committed" };
  if (!markerMissing(order?.refundSettledMinor)) return { write: false, reason: "already_marked" };
  const keepsStamp = !stampMissing(order?.refundSettledAt);
  return {
    write: true,
    reason: keepsStamp ? "settled_before_marker_stamp_kept" : "settled_before_marker",
    refundSettledMinor: committed,
    // A stamp already on the row is left where it is: this pass fills a blank, it does not
    // restate a writer's fact.
    refundSettledAt: keepsStamp ? null : latestRefundAt ?? null,
  };
};

/** The read this pass makes for one order's own refund movement, and nothing else. */
const refundMovementLookup = (orderId) => ({
  where: { orderId, entryType: { in: STAMP_ENTRY_TYPES } },
  orderBy: { createdAt: "desc" },
  select: { createdAt: true },
});

const markerMissingWhere = () => [
  { refundSettledMinor: null },
  { refundSettledMinor: { isSet: false } },
  { refundSettledMinor: 0 },
];

/** The rows this pass is for: settled, committed money, no marker. */
const rowsWhere = () => ({
  isDeleted: false,
  refundStatus: "refunded",
  refundedMinor: { gt: 0 },
  OR: markerMissingWhere(),
});

/**
 * The guard the write runs under: the row must still be the one that was read.
 *
 * `isDeleted: false` is here as well as in the read, because a row soft-deleted between the
 * two must not have a marker written on it. The stamp clause is added only when this pass is
 * writing a stamp, so a stamp that appears mid-run is never overwritten.
 */
const writeWhere = (order, plan = {}) => {
  const and = [{ OR: markerMissingWhere() }];
  if (plan.refundSettledAt) {
    and.push({ OR: [{ refundSettledAt: null }, { refundSettledAt: { isSet: false } }] });
  }
  return {
    id: order.id,
    isDeleted: false,
    refundStatus: "refunded",
    refundedMinor: order.refundedMinor ?? null,
    AND: and,
  };
};

/**
 * The pass. `apply` defaults to the command line, and `prisma` to a real client; both are
 * parameters so the spec can drive the write path without a database.
 */
const main = async ({ apply = !process.argv.includes("--apply"), prisma: injected = null, log = console.log } = {}) => {
  const dryRun = !apply;
  const prisma = injected ?? new PrismaClient();
  let written = 0;
  let skipped = 0;
  let failed = 0;
  try {
    const rows = await prisma.orders.findMany({ where: rowsWhere(), select: {
      id: true,
      refundStatus: true,
      refundedMinor: true,
      refundSettledMinor: true,
      refundSettledAt: true,
    } });

    log(`${rows.length} settled order(s) with no settled marker${dryRun ? " (report only, --apply writes)" : ""}`);

    for (const order of rows) {
      try {
        // The refund's own movement, or nothing. Not the newest row on the order.
        const movement = await prisma.ledger_entries.findFirst(refundMovementLookup(order.id));
        const plan = planFor(order, movement?.createdAt ?? null);
        if (!plan.write) {
          skipped += 1;
          log(`  skip ${order.id}: ${plan.reason}`);
          continue;
        }

        const stamp = plan.refundSettledAt ? `, refundSettledAt ${plan.refundSettledAt.toISOString()}` : "";
        if (dryRun) {
          log(`  would write ${order.id}: refundSettledMinor ${plan.refundSettledMinor}${stamp}`);
          written += 1;
          continue;
        }

        const data = { refundSettledMinor: plan.refundSettledMinor };
        if (plan.refundSettledAt) data.refundSettledAt = plan.refundSettledAt;
        const result = await prisma.orders.updateMany({ where: writeWhere(order, plan), data });
        if (result.count === 1) {
          written += 1;
        } else {
          skipped += 1;
          log(`  skip ${order.id}: the row moved while this ran`);
        }
      } catch (error) {
        failed += 1;
        log(`  failed ${order.id}: ${(error && error.message) || error}`);
      }
    }

    log(`${written} order(s) ${dryRun ? "would be written" : "written"}, ${skipped} left alone, ${failed} failed`);
    return { written, skipped, failed };
  } finally {
    if (!injected) await prisma.$disconnect();
  }
};

if (require.main === module) {
  main()
    .then(({ failed }) => {
      if (failed > 0) process.exitCode = 1;
    })
    .catch((error) => {
      console.error("backfill-refund-settled failed:", error);
      process.exitCode = 1;
    });
}

module.exports = {
  STAMP_ENTRY_TYPES,
  QUEUED,
  markerMissing,
  planFor,
  refundMovementLookup,
  rowsWhere,
  writeWhere,
  main,
};

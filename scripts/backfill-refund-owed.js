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
//     The settled marker goes with that flip (see finishSettledOrder): without it the
//     row lands in exactly the shape backfill-refund-settled.js repairs, and is only
//     covered when that pass runs afterwards. Two scripts whose result depends on
//     their order is not a repair.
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

// An order document written without isDeleted cannot be reached by any typed
// Prisma filter - the field is required in the schema, so `isSet: false` is
// refused at runtime, and `false`, `not: true` and `NOT: { isDeleted: true }` all
// miss it. Raw Mongo can express it, so this writes false on those documents
// before anything reads them. Report-only unless --apply, like the rest.
const repairIsDeleted = async () => {
  const missing = { isDeleted: { $exists: false } };
  const counted = await prisma.$runCommandRaw({ count: "orders", query: missing });
  const count = Number(counted?.n ?? 0);
  console.log(
    `${count} order(s) with no isDeleted field${dryRun ? " (report only, --apply writes false on them)" : ""}`,
  );
  if (dryRun || count === 0) return count;
  const result = await prisma.$runCommandRaw({
    update: "orders",
    updates: [{ q: missing, u: { $set: { isDeleted: false } }, multi: true }],
  });
  console.log(`  wrote isDeleted: false on ${Number(result?.nModified ?? result?.n ?? 0)} order(s)`);
  return count;
};

// A marker that says nothing: absent, null, or the zero the old arithmetic left behind.
const markerMissing = (value) =>
  value === null || value === undefined || Math.round(Number(value)) === 0;

/**
 * The ledger row the hand payout wrote for a settled case.
 *
 * `settleManualRefund` records the payout as a `cod_settlement` row carrying the case's id
 * and the amount that actually moved (case-decision.ts:748-766), so this row is the proof of
 * both the figure and the moment. A case's decision amount is not: it is what the case
 * decided, and it is larger than the payout wherever the provider had already settled part of
 * the decision before a person paid the rest.
 */
const payoutFor = (caseId) => ({
  where: { caseId, entryType: "cod_settlement" },
  orderBy: { createdAt: "desc" },
  select: { amountMinor: true, createdAt: true },
});

/**
 * The settled marker to write on an order this pass finishes, or nothing.
 *
 * Written here because the flip knows the case settled and this is the only place that can
 * say what moved: the settle route writes the marker in its own transaction
 * (case-decision.ts:810), and a row this pass flips without it is left reading as a refunded
 * order that has returned nothing - which is what revenue subtracts from. No payout row means
 * no figure and no stamp: the row keeps the shape backfill-refund-settled.js covers rather
 * than being given a number nothing proves.
 */
const settledMarkerData = (order, payout) => {
  const paid = Math.round(Number(payout?.amountMinor ?? 0));
  if (paid <= 0) return {};
  if (!markerMissing(order?.refundSettledMinor)) return {};
  return {
    refundSettledMinor: paid,
    // A stamp already on the order is the writer's fact, and this pass fills blanks.
    ...(order?.refundSettledAt ? {} : { refundSettledAt: payout.createdAt }),
  };
};

/**
 * Finish an order whose case is already settled: flip it to refunded, clear what a queued row
 * carries, and write the settled marker the payout proves.
 */
const finishSettledOrder = async ({ prisma, order, settled, dryRun, log = console.log }) => {
  const payout = await prisma.ledger_entries.findFirst(payoutFor(settled.id));
  const marker = settledMarkerData(order, payout);
  log(
    `  ${order.id} (manual_pending) -> refunded: case ${settled.id} is already settled` +
      (marker.refundSettledMinor
        ? `, settled marker ${marker.refundSettledMinor}`
        : ", no payout row on the case so no settled marker"),
  );
  if (dryRun) return 0;
  // The marker figures as this pass read them, pinned in the guard.
  //
  // Where the order carries no marker this write adds one, and the two writers that can land
  // between the read and this write - the case settle and the queue settle - both record one. A
  // guard that pinned the status alone would let this pass overwrite a figure and a stamp another
  // writer measured, with the ones it measured before they existed: the row would then read as
  // settled by an amount nothing proves. The pin is the absence this pass read, in the shape the
  // optional columns need (an absent field is not null on this client - see
  // packages/libs/mongo/unset.js for the same two arms).
  //
  // Where the order already carries a marker this pass writes none over it, so there is nothing to
  // pin and the flip has to keep matching.
  const markerPin = markerMissing(order?.refundSettledMinor)
    ? {
        AND: [
          { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
          { OR: [{ refundSettledAt: null }, { refundSettledAt: { isSet: false } }] },
        ],
      }
    : {};
  const closed = await prisma.orders.updateMany({
    where: { id: order.id, refundStatus: "manual_pending", ...markerPin },
    data: {
      refundStatus: "refunded",
      refundOwedMinor: null,
      // The base is the marker this cap was measured from, and a cap that is cleared
      // takes its base with it in the same write (prisma/schema.prisma:584-590): a base
      // that outlives its cap prices the next one against an older obligation, and the
      // buyer comes up short by the difference.
      refundSettledBaseMinor: null,
      refundNote: null,
      ...marker,
    },
  });
  return closed.count;
};

/**
 * The cap a queued row gets, and where it came from.
 *
 * Two things this has to get right, and both are about what the figure MEANS rather than about
 * arithmetic:
 *
 * - A case that recorded an amount - including a recorded zero - is the answer. The read used to be
 *   `decisionAmountMinor: { gt: 0 }` with `ownerAmount > 0` beside it, so a case priced at nothing
 *   was indistinguishable from a case that never priced, and the row fell through to the order
 *   total. "Nobody priced this" and "somebody priced this at nothing" are different facts, and only
 *   the second is a person's decision.
 * - Both queued statuses read the case. `manual` used to skip the read entirely.
 *
 * `sourceKind` is the marker the write records: "case" when a case recorded the figure, "inferred"
 * when the order total stood in for one.
 */
const capFor = async ({ prisma, order, owner }) => {
  const fromCase = async () => {
    const ownerAmount = owner?.decisionAmountMinor;
    if (ownerAmount !== null && ownerAmount !== undefined) {
      return { amountMinor: Math.round(Number(ownerAmount)), caseId: owner.id };
    }
    const decided = await prisma.order_cases.findFirst({
      // Not `gt: 0`: a recorded zero is a decision, and filtering it out is what made it
      // invisible.
      where: { orderId: order.id, decisionAmountMinor: { not: null } },
      orderBy: { updatedAt: "desc" },
      select: { id: true, decisionAmountMinor: true },
    });
    if (decided && decided.decisionAmountMinor !== null && decided.decisionAmountMinor !== undefined) {
      return { amountMinor: Math.round(Number(decided.decisionAmountMinor)), caseId: decided.id };
    }
    return null;
  };

  if (QUEUED.includes(order.refundStatus)) {
    const priced = await fromCase();
    if (priced) {
      return {
        owedMinor: priced.amountMinor,
        source: `case ${priced.caseId}'s decision amount`,
        sourceKind: "case",
      };
    }
  }

  return {
    owedMinor: minor(order.total),
    source: "the order total, which may not account for a partial refund",
    sourceKind: "inferred",
  };
};

const main = async () => {
  // Before the pricing read: a row nobody can see is a row nobody can price.
  await repairIsDeleted();

  const rows = await prisma.orders.findMany({
    where: {
      // A plain false, for the same reason the queue read uses one: Prisma cannot
      // express "no value there" for a required field. repairIsDeleted() above
      // writes false on the documents that have none, which is what makes this
      // read reach them.
      isDeleted: false,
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
      refundSettledMinor: true,
      refundSettledAt: true,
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
        written += await finishSettledOrder({ prisma, order, settled, dryRun });
        continue;
      }
    }

    // Both queued statuses consult the case. The case used to be read only inside the
    // manual_pending branch, so a `manual` row landed on the order total whatever its case said -
    // the same order priced two ways depending on which of the two statuses it happened to hold.
    const priced = await capFor({ prisma, order, owner });
    const owedMinor = priced.owedMinor;
    const source = priced.source;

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
      // The marker as well as the figure: without it a row this pass priced cannot be told
      // from one a person priced at the full total, so "has this run" is unanswerable from the
      // data and a later repair has nothing to select on.
      data: { refundOwedMinor: owedMinor, refundOwedSource: priced.sourceKind },
    });
    written += result.count;
  }

  console.log(
    `${dryRun ? "would write" : "wrote"} ${dryRun ? rows.length - skipped : written}, skipped ${skipped}`,
  );
};

if (require.main === module) {
  main()
    .catch((error) => {
      console.error("backfill-refund-owed failed:", error);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = { markerMissing, payoutFor, settledMarkerData, finishSettledOrder, capFor, main };

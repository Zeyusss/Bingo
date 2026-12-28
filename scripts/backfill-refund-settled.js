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
//     already "refunded", whose marker is absent or zero, and which carries a row of its own
//     refund movement. A row with no such row is reported and left alone: the status column
//     is not evidence that money moved, because several writers set it without writing one
//     (see planFor), and the marker is the field revenue subtracts, so writing it there
//     would assert the money came back on the strength of a status.
//   - `refundSettledAt`, from the refund's own ledger row (`entryType: "refund"`), and only
//     when the row has no stamp yet. Never from another movement on the order: the seller
//     sync's `sale_reversal` answers a refund with its own clock, and `sale_earning`,
//     `chargeback_loss`, `chargeback_won`, `cod_settlement` and the rest are other movements
//     entirely, so a stamp taken from any of them lands later than the refund did. A later
//     stamp is not a smaller number - `caseHandRefundPrice` reads it against the case's
//     decidedAt and answers "unprovable", which strands a hand refund that would otherwise
//     pay in full. No refund row, no stamp, and now no marker either: absent is the honest
//     answer, and a row this pass cannot prove is reported rather than priced.
//
// What it deliberately does not do:
//   - It does not touch a row whose marker is already above zero. A second run writes
//     nothing, and a row a writer has since priced is never restated. That exclusion is
//     the decision this pass makes about a marker that is SHORT but nonzero, and it is
//     made on purpose rather than left implied: reaching that row means deciding whether
//     the shortfall is a missing write or money that genuinely has not settled, and this
//     pass reads no provider to tell the two apart. Writing the committed total over a
//     marker a writer priced would restate the figure `caseHandRefundPrice` measures a
//     hand payout from, in the direction that pays twice. So the row stays outside this
//     pass, and outside every other automated net - `check-settled-marker-one-way` reads
//     where the column may be written and not what it says, and the case that pins this
//     shape is an integration case that does not run in the unit set. Repairing it needs a
//     provider pass and its own row; this script says what it reaches and stops there.
//   - It does not accept the seller ledger's `sale_reversal` as the movement it needs. That
//     row proves a refund settled but not how much of the buyer's money it was: it carries
//     the seller's share of the sale, which is a different figure, and the marker this pass
//     writes is the figure revenue subtracts and a hand payout is priced from. It is not
//     guaranteed to exist either - the refund paths sync the ledger quietly, and a movement
//     the writer cannot make is recorded in ledger_refusals instead of written - so a row
//     with no refund movement may still have money back. The proof for the figure only
//     exists where the writer had it: the provider's answer, or a case's payout row.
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
// --dry-run forces the report even if --apply is on the same line. A script that rewrites a
// money column does not write because someone ran it to look, and the flag an operator
// reaches for when they mean to look has to be the one that cannot write.
//
// The command line is read strictly. `--apply` and `--dry-run` are the only arguments, and
// anything else is refused by name, with nothing read and nothing written: `--apply=true`,
// `--APPLY`, `--aply`, `-a`, `--no-apply`, a bare `apply`, a stray `--`, `--dryrun` and
// `--dry-run=true` all used to read as "no --apply", so a typo'd write printed
// "(report only, --apply writes)" and exited 0, and a wrapper checking $? called the typo a
// successful report. The other way round, `--apply --dryrun` and `--apply --dry-run=true`
// wrote. Guessing what an operator meant is worse than refusing to guess.
//
// The exit status says which of the two ran, so no caller has to read the log to tell them
// apart:
//   0  --apply ran and no row failed (it wrote, or there was nothing left to write)
//   1  a row failed, or the pass itself threw
//   2  report only: nothing was written
//   3  the command line was refused: nothing ran
//
// Safe to run more than once: the read selects only rows with an absent or zero marker, and
// every write is guarded on the row still being the one that was read - not deleted, still
// refunded, the committed total unchanged, the marker still absent or zero, and the stamp
// still absent when this pass is writing one - so a settle that lands while it runs is never
// restated.
//
// A row that throws does not end the pass: it is counted, named, and the run continues, so
// the operator gets "what landed" as a number rather than a stack trace over a half-written
// table. Any failure at all exits 1.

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
  // The evidence that this order's refund actually moved. A stamp already on the row is a
  // writer's own record of the movement, so it counts; without one, the only thing that
  // proves the money left is the order's own `refund` ledger row. The status column is not
  // proof: `refundRecord(true)` writes "refunded" with the committed total from the refund
  // job and the out-of-stock webhook, the webhook's full-refund promotion writes it, and
  // neither writes a `refund` row - so a status-only row reaches this pass with nothing on
  // it that says the money went back. Its marker is the figure revenue subtracts, which
  // makes writing it a claim about the money rather than a repair of a stale label.
  if (!keepsStamp && stampMissing(latestRefundAt)) return { write: false, reason: "no_refund_movement" };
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

// What the process exits with. 0 and 2 are the pair a wrapper has to tell apart: before this
// both were 0, so "it wrote" and "it only reported" were the same answer to $?.
const EXIT_CODES = Object.freeze({ wrote: 0, failed: 1, reported: 2, refused: 3 });

// The only two arguments this script takes. Nothing else is a spelling of either of them.
const ACCEPTED_ARGUMENTS = ["--apply", "--dry-run"];

/**
 * The command line, read strictly.
 *
 * `argv` is `process.argv`-shaped: its first two entries are the runtime and the script, so
 * only what follows them is read. A token that is not exactly `--apply` or `--dry-run` is
 * refused rather than ignored - a mistyped `--apply` must not come back as "no --apply",
 * because that answer is indistinguishable from a report someone asked for.
 */
const parseArgv = (argv = process.argv) => {
  const tokens = argv.slice(2);
  const refused = tokens.filter((token) => !ACCEPTED_ARGUMENTS.includes(token));
  const accepted = tokens.filter((token) => ACCEPTED_ARGUMENTS.includes(token));
  // `--apply` is the only thing that writes, and `--dry-run` beats it: an operator who asked
  // to look at the pass gets a report even if both flags are on the same line.
  return { refused, apply: accepted.includes("--apply") && !accepted.includes("--dry-run") };
};

/** A refused command line. Carries the tokens, so a caller can name every one of them. */
class RefusedArgument extends Error {
  constructor(tokens) {
    super(
      `refusing ${tokens.map((token) => JSON.stringify(token)).join(", ")}: ` +
        `the only arguments are ${ACCEPTED_ARGUMENTS.join(" and ")}`
    );
    this.name = "RefusedArgument";
    this.tokens = tokens;
  }
}

/**
 * The pass. `apply` defaults to the command line - true only when `--apply` was passed, so
 * running this script to look at it reports and writes nothing - and `prisma` to a real
 * client; both are parameters so the spec can drive the write path without a database.
 *
 * A refused command line throws here rather than answering `false`: a caller that reached
 * this function with a typo has to see it, and `false` is what the typo used to look like.
 */
const applyFromArgv = (argv = process.argv) => {
  const { refused, apply } = parseArgv(argv);
  if (refused.length > 0) throw new RefusedArgument(refused);
  return apply;
};

const main = async ({ apply = applyFromArgv(), prisma: injected = null, log = console.log } = {}) => {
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

    log(
      `${rows.length} settled order(s) with no settled marker${apply ? "" : " (report only, --apply writes)"}`
    );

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
        if (!apply) {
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

    log(`${written} order(s) ${apply ? "written" : "would be written"}, ${skipped} left alone, ${failed} failed`);
    return { written, skipped, failed };
  } finally {
    if (!injected) await prisma.$disconnect();
  }
};

/**
 * The command line as the process runs it, returning the exit status rather than setting it.
 *
 * Split out so the spec can drive the three answers that matter - wrote, reported, refused -
 * without a database and without a child process: the numbers a wrapper reads are the thing
 * this finding is about, and a mapping nobody exercises is how they drifted the first time.
 */
const runCli = async ({ argv = process.argv, run = main, log = console.log, error = console.error } = {}) => {
  const { refused, apply } = parseArgv(argv);
  if (refused.length > 0) {
    error(`backfill-refund-settled: ${new RefusedArgument(refused).message}`);
    error("backfill-refund-settled: usage: node scripts/backfill-refund-settled.js [--apply] [--dry-run]");
    return EXIT_CODES.refused;
  }
  try {
    const { failed } = await run({ apply, log });
    if (failed > 0) return EXIT_CODES.failed;
    return apply ? EXIT_CODES.wrote : EXIT_CODES.reported;
  } catch (error_) {
    error("backfill-refund-settled failed:", error_);
    return EXIT_CODES.failed;
  }
};

if (require.main === module) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}

module.exports = {
  STAMP_ENTRY_TYPES,
  ACCEPTED_ARGUMENTS,
  EXIT_CODES,
  RefusedArgument,
  parseArgv,
  runCli,
  applyFromArgv,
  QUEUED,
  markerMissing,
  planFor,
  refundMovementLookup,
  rowsWhere,
  writeWhere,
  main,
};

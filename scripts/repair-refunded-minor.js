#!/usr/bin/env node
// One-time repair: a settled hand refund that left the cap above the money that moved.
//
// `refundedMinor` is the cap the next decision reads. A cash decision reserves its amount on
// the order, and the settle used to leave that reservation in place while it paid the
// remainder out - so on a refund whose obligation had provider money settled inside the
// decision's lifetime, the row ended up carrying the reservation plus the payout instead of
// what was actually committed. The settle is fixed at case-decision.ts:975; this is the pass
// over the rows that were written before it.
//
// The rule it applies, and why it needs no per-case reconstruction. On a row whose status is
// "refunded", every committed pound has moved: `refundRecord(true, ...)` and the settle both
// clear `refundOwedMinor` and the base in the same write that sets the status. So the
// committed figure should equal the settled marker, and whatever it carries above the marker
// is the defect. Per row:
//
//   gap    = refundedMinor - refundSettledMinor
//   target = max(refundedMinor - gap, refundSettledMinor)
//
// Read the arithmetic honestly: with gap defined as the excess over the marker, `committed -
// gap` is the marker, so today the max changes nothing and the pass sets the committed figure
// to the marker. The floor is written anyway because the marker is the figure that proves
// money moved - `settledMarkerFor` starts it at the write's own amount on a row that carries
// none, and order-refund-record.ts says such a row reads low until the one-off pass - so any
// narrower reading of gap must not take committed below it. Rows with no marker at all are
// outside the population entirely: without one there is nothing to repair towards.
//
// What it deliberately does not do:
//   - It does not touch `refundSettledMinor`, `refundOwedMinor`, `refundSettledAt`,
//     `refundSettledBaseMinor` or any status. It repairs the committed figure only.
//   - It does not touch a queued row (`manual`, `manual_pending`) or any status other than
//     "refunded". On a queued row the committed figure is the reservation a settle click
//     pays out, and lowering it there would change what a person is about to be paid.
//   - It does not raise a figure. A row whose committed total is at or below its marker is
//     left alone: this pass only takes an overstatement off.
//
// What it does not repair, and why that is its own cut: this pass only takes money off. The
// other half of the same defect - a settled row whose committed figure is below the money that
// moved - is counted and printed as its own line and left alone, because a pass that can raise
// a shop's reported revenue is a different approval on the same field with the same readers, and
// two directions in one script is how a person runs the second half without reading it.
//
// The one writer of `refundedMinor` that leaves the order's log untouched, and on purpose. Every
// other writer moves the column as part of the fact it appends - the append is the account and the
// column is what has to match it. This pass is the other way round: it writes the column to the
// fold the log already holds, so there is nothing a new entry could say that the existing entries do
// not already say, and an entry appended to describe a repair would make the log chase the column it
// is supposed to be the account for. `refunded-minor-write.ts` names this script for the same
// reason, and its census line and this paragraph are meant to be read together.
//
// Known limits, stated rather than grown here: the read is wider than the population by design
// (the committed/marker comparison is between two columns, which a Prisma filter cannot make),
// and it is bounded because the population is refunded rows; there is no batching and no cursor.
// `planFor`'s `no_marker` branch cannot be produced by `rowsWhere`, which already asks for a
// marker - it stays as defence against a caller that does not exist yet.
//
// Usage:
//   node scripts/repair-refunded-minor.js                        # report only (the default)
//   node scripts/repair-refunded-minor.js --apply                # write
//   node scripts/repair-refunded-minor.js --report run.json      # either mode, writes a record
//   node scripts/repair-refunded-minor.js --apply --report run.json
//
// --dry-run forces the report even if --apply is on the same line, and the command line is
// read strictly: `--apply` and `--dry-run` are the only arguments, and anything else is
// refused by name with nothing read and nothing written. A typo must not come back as "no
// --apply", because that answer is indistinguishable from a report someone asked for.
//
// The dry run is also the measurement: the first line is the population this pass found, and
// nothing is written before it is printed. The report prints the count, the total it would
// take off, and up to SAMPLE_LIMIT row ids with their before and after figures.
//
// Exit status says which of the two ran:
//   0  --apply ran and no row failed (it wrote, or there was nothing left to write)
//   1  a row failed, or the pass itself threw
//   2  report only: nothing was written
//   3  the command line was refused: nothing ran
//
// Safe to run more than once: every write is guarded on the row still being the one that was
// read - not deleted, still refunded, both figures unchanged - so a settle that lands while
// this runs is never restated, and a second run finds nothing to do.

const { writeFileSync } = require("node:fs");
const { PrismaClient } = require("@prisma/client");

const SAMPLE_LIMIT = 20;

const round = (value) => Math.round(Number(value ?? 0));

const markerMissing = (value) => value === null || value === undefined;

/**
 * What this pass would write for one order, or why it leaves it alone.
 *
 * Pure, so the unit spec can drive every branch without a database.
 */
const planFor = (order) => {
  const status = String(order?.refundStatus ?? "");
  if (status !== "refunded") return { write: false, reason: "not_settled" };
  const marker = round(order?.refundSettledMinor);
  if (markerMissing(order?.refundSettledMinor)) return { write: false, reason: "no_marker" };
  // The marker is only a whole figure on a row that recorded the base it was measured from.
  // Before that column existed the marker started at the write's own amount and reads low, so
  // subtracting to it would take money off a row where the money had moved - on a refunded row
  // that raises the shop's reported revenue. `refundSettledBaseMinor` is every cap writer's own
  // statement that the marker is complete, and a row without it is named and left to a person.
  if (markerMissing(order?.refundSettledBaseMinor)) return { write: false, reason: "no_base" };
  const committed = round(order?.refundedMinor);
  if (committed <= marker) return { write: false, reason: "not_overstated" };
  const gap = committed - marker;
  return {
    write: true,
    reason: "overstated",
    gap,
    refundedMinor: Math.max(committed - gap, marker),
  };
};

/**
 * The rows this pass reads: settled, with a marker to repair towards.
 *
 * The comparison this pass is for - committed above the marker - is between two columns, and
 * a Prisma filter compares a column to a value, so it is made in `planFor` instead. The read
 * is therefore every settled row carrying a marker, and the population is what survives the
 * plan: on a table this size that is one pass, and the alternative is a raw command this
 * script would then have to keep in step with the schema by hand.
 */
const rowsWhere = () => ({
  isDeleted: false,
  refundStatus: "refunded",
  refundSettledMinor: { not: null },
});

/**
 * The guard the write runs under: the row must still be the one that was read.
 *
 * Both figures are pinned to the values the target was computed from, so a settle that moves
 * either one between the read and the write matches nothing and the row is reported instead.
 */
const writeWhere = (order) => ({
  id: order.id,
  isDeleted: false,
  refundStatus: "refunded",
  refundedMinor: order.refundedMinor ?? null,
  refundSettledMinor: order.refundSettledMinor ?? null,
});

const EXIT_CODES = Object.freeze({ wrote: 0, failed: 1, reported: 2, refused: 3 });

const ACCEPTED_ARGUMENTS = ["--apply", "--dry-run"];

/**
 * The command line, read strictly: only what follows the runtime and the script.
 *
 * `--report <path>` is the one argument that carries a value. A pass that writes money columns
 * leaves no trace but stdout otherwise, so a production run is only as auditable as whoever
 * captured the terminal - and a dry run's measurement is worth keeping for the same reason. The
 * file is written in both modes, so the number a person reports before writing is the number on
 * record rather than a scrollback. `backfill-refund-settled.js` has no such convention, which is
 * why this one is stated here instead of copied: two shapes for one kind of pass is how a repair
 * becomes unrepeatable.
 */
const parseArgv = (argv = process.argv) => {
  const tokens = argv.slice(2);
  const refused = [];
  const accepted = [];
  let report = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "--report") {
      const value = tokens[i + 1];
      if (!value || value.startsWith("--")) refused.push(token);
      else {
        report = value;
        i += 1;
      }
      continue;
    }
    if (token.startsWith("--report=")) {
      const value = token.slice("--report=".length);
      if (!value) refused.push(token);
      else report = value;
      continue;
    }
    if (ACCEPTED_ARGUMENTS.includes(token)) accepted.push(token);
    else refused.push(token);
  }
  return { refused, report, apply: accepted.includes("--apply") && !accepted.includes("--dry-run") };
};

/** A refused command line. Carries the tokens, so a caller can name every one of them. */
class RefusedArgument extends Error {
  constructor(tokens) {
    super(
      `refusing ${tokens.map((token) => JSON.stringify(token)).join(", ")}: ` +
        `the only arguments are ${ACCEPTED_ARGUMENTS.join(" and ")} and --report <path>`
    );
    this.name = "RefusedArgument";
    this.tokens = tokens;
  }
}

const applyFromArgv = (argv = process.argv) => {
  const { refused, apply } = parseArgv(argv);
  if (refused.length > 0) throw new RefusedArgument(refused);
  return apply;
};

/** The same for the run record, so a caller can take one from the command line or hand one in. */
const reportFromArgv = (argv = process.argv) => {
  const { refused, report } = parseArgv(argv);
  if (refused.length > 0) throw new RefusedArgument(refused);
  return report;
};

const main = async ({
  apply = applyFromArgv(),
  report = null,
  prisma: injected = null,
  log = console.log,
} = {}) => {
  const prisma = injected ?? new PrismaClient();
  let written = 0;
  let skipped = 0;
  let failed = 0;
  let takenOff = 0;
  let sample = 0;
  let understated = 0;
  const startedAt = new Date().toISOString();
  try {
    const rows = await prisma.orders.findMany({
      where: rowsWhere(),
      select: {
        id: true,
        refundStatus: true,
        refundedMinor: true,
        refundSettledMinor: true,
        refundSettledBaseMinor: true,
      },
    });

    const plans = [];
    const declined = [];
    for (const order of rows) {
      const plan = planFor(order);
      // The other half of the same defect, counted and not repaired here: a settled row whose
      // committed figure is below the money that moved. This pass only takes money off, so a
      // pass that could raise it would be a second approval on the same field with the same
      // readers. Printed so "0 rows over" cannot be read as "the field is clean".
      if (plan.reason === "not_overstated" && round(order.refundedMinor) < round(order.refundSettledMinor)) {
        understated += 1;
      }
      if (plan.write) plans.push({ order, plan });
      else {
        skipped += 1;
        // Named, not just counted: a pass that silently declines is the same defect in a
        // quieter form, and `no_base` is a row a person has to look at rather than one this
        // pass can decide.
        declined.push({ order, reason: plan.reason });
      }
    }

    // The population, printed before anything is written.
    log(
      `${plans.length} settled order(s) carry more committed than moved ` +
        `(${rows.length} read, ${skipped} left alone)${apply ? "" : " - report only, --apply writes"}`
    );
    log(`${plans.reduce((sum, { plan }) => sum + plan.gap, 0)} minor units would come off in total`);
    for (const { order, reason } of declined) {
      log(
        `  decline ${order.id}: ${reason}` +
          (reason === "no_base"
            ? " - the marker on this row is not a whole figure, so a person has to price it"
            : ""),
      );
    }

    for (const { order, plan } of plans) {
      if (sample < SAMPLE_LIMIT) {
        sample += 1;
        log(
          `  ${order.id}: refundedMinor ${round(order.refundedMinor)} -> ${plan.refundedMinor} ` +
            `(marker ${round(order.refundSettledMinor)}, gap ${plan.gap})`
        );
      }
      try {
        if (!apply) {
          written += 1;
          takenOff += plan.gap;
          continue;
        }
        const result = await prisma.orders.updateMany({
          where: writeWhere(order),
          data: { refundedMinor: plan.refundedMinor },
        });
        if (result.count === 1) {
          written += 1;
          takenOff += plan.gap;
        } else {
          skipped += 1;
          log(`  skip ${order.id}: the row moved while this ran`);
        }
      } catch (error) {
        failed += 1;
        log(`  failed ${order.id}: ${(error && error.message) || error}`);
      }
    }

    if (plans.length > sample) log(`  ... ${plans.length - sample} more not listed`);
    log(`${understated} settled row(s) carry less committed than moved, not repaired here`);
    log(
      `${written} order(s) ${apply ? "written" : "would be written"}, ` +
        `${takenOff} minor units ${apply ? "taken off" : "would come off"}, ` +
        `${skipped} left alone, ${failed} failed`
    );
    if (report) {
      // What it wrote and what it declined, on disk, in both modes: the record a person audits
      // afterwards cannot be the terminal they happened to have open.
      writeFileSync(
        report,
        `${JSON.stringify(
          {
            startedAt,
            finishedAt: new Date().toISOString(),
            mode: apply ? "apply" : "dry-run",
            read: rows.length,
            written,
            minorUnitsTakenOff: takenOff,
            declined: declined.map(({ order, reason }) => ({ id: order.id, reason })),
            understatedNotRepaired: understated,
            failed,
          },
          null,
          2,
        )}
`,
      );
      log(`run record written to ${report}`);
    }
    return { written, skipped, failed, takenOff, understated };
  } finally {
    if (!injected) await prisma.$disconnect();
  }
};

if (require.main === module) {
  let apply;
  let report;
  try {
    const parsed = parseArgv();
    if (parsed.refused.length > 0) throw new RefusedArgument(parsed.refused);
    apply = parsed.apply;
    report = parsed.report;
  } catch (error) {
    console.error(`repair-refunded-minor: ${error.message}`);
    process.exit(EXIT_CODES.refused);
  }
  main({ apply, report })
    .then(({ failed }) => {
      process.exit(failed > 0 ? EXIT_CODES.failed : apply ? EXIT_CODES.wrote : EXIT_CODES.reported);
    })
    .catch((error) => {
      console.error(`repair-refunded-minor: ${(error && error.stack) || error}`);
      process.exit(EXIT_CODES.failed);
    });
}

module.exports = { planFor, rowsWhere, writeWhere, parseArgv, applyFromArgv, reportFromArgv, main, RefusedArgument, EXIT_CODES };

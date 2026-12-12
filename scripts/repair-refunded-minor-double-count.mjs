#!/usr/bin/env node
// Report the orders whose committed refund figure counts money twice. Reports only.
//
// Row 2071. `refundedMinor` carries two kinds of figure: money that moved, and a decision's
// reservation recorded before anything leaves. Until the clamp landed in
// `recordRefundedMinor`, the reservation branch took the whole amount while the money-moved
// branch subtracted what had already arrived, so a refund that settled before the decision
// that reserved it was counted twice: the order reads more refunded than ever moved, the
// shop's revenue subtracts the larger figure, and the cap a later decision reads (the total
// minus this column) is short by the same amount.
//
// The clamp stops new rows from reaching this shape. It does not repair rows already written,
// and this pass is the measurement that has to come before any repair: it writes nothing, it
// prints the population, the denominator and the ids, and it exits non-zero when there is
// anything to repair so a pipeline cannot mistake "found some" for "clean".
//
// What it looks for, and why each shape is evidence rather than a guess:
//
//   0. Never a row whose status is "refunded": `scripts/repair-refunded-minor.js` owns that
//      population, and a row can be both refunded and still carry a live reservation. Excluding
//      the status here is what makes the two reports disjoint by construction rather than by
//      argument, so the next person cannot run the wrong one on a row.
//
//   1. A row with a live reservation (`refundOwedMinor > 0`) whose column is above the
//      obligation it can account for: `refundedMinor > refundSettledMinor + refundOwedMinor`.
//      The reservation covers the money it was taken for and the marker covers the money that
//      arrived, so anything above their sum is a figure no commitment and no movement explains.
//      That is the double count's own signature, and it does not flag a row that is merely
//      over-refunded for another reason.
//
//   2. `refundedMinor > total`. Reported separately, because it can be a legitimate write: a
//      refund that moved past the order is recorded whatever the total says
//      (`moneyMoved: true` never refuses), so this shape is a fact about the money rather than
//      a defect on its own. It is printed for the reviewer to look at, and it is not counted
//      in the repair population. The two figures are in different units - `total` is EGP in a
//      Float, `refundedMinor` is piastres in an Int - so the comparison converts the total
//      first; comparing them raw calls every row over total.
//
// Usage:
//   node scripts/repair-refunded-minor-double-count.mjs             # report, writes nothing
//   node scripts/repair-refunded-minor-double-count.mjs --limit 50  # cap the ids printed
//   node scripts/repair-refunded-minor-double-count.mjs --self-check # prove the predicates on fixtures
//
// There is no --apply yet, on purpose: the repair needs the population reviewed first, and a
// script that can write before anyone has read the number is how a repair becomes a second
// defect.
//
// Relation to `scripts/repair-refunded-minor.js`, which stays: that one repairs settled rows
// (status "refunded", the gap above the settled marker, with `--apply`). This one measures
// live-reservation rows, which that predicate cannot see. The populations are disjoint by
// construction, so this sits beside it rather than replacing it; merging or removing either is
// its own row.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** A figure in piastres, whatever shape the driver handed back. */
export const minorOf = (value) => Math.max(0, Math.round(Number(value ?? 0)));

/** An order total in EGP, in piastres. `total` is a Float in major units. */
export const totalMinorOf = (totalEgp) => Math.max(0, Math.round(Number(totalEgp ?? 0) * 100));

/** The double count's own signature: a live reservation with the column above what it explains. */
export const isDoubleCounted = (row) =>
  minorOf(row.refundOwedMinor) > 0 &&
  minorOf(row.refundedMinor) > minorOf(row.refundSettledMinor) + minorOf(row.refundOwedMinor);

/** Reported for review, never counted as a repair population. */
export const isOverTotal = (row) => minorOf(row.refundedMinor) > totalMinorOf(row.total);

/**
 * A Mongo `_id` arrives from `$runCommandRaw` as Extended JSON, so `String(id)` prints
 * `[object Object]`. A repair report whose ids cannot be acted on is not a report.
 */
export const idOf = (value) => {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (typeof value.$oid === "string") return value.$oid;
    if (typeof value.toString === "function" && value.toString() !== "[object Object]") return value.toString();
  }
  return JSON.stringify(value);
};

// The verifier's four rows, at the figures it stated rather than at figures rebuilt to fit:
// total in EGP, everything else in piastres. A and C are the double count with a known excess
// (1000 and 5000); B is the control that is over its total and NOT double counted, which is the
// row that separates the two populations; D sits exactly on the boundary.
const FIXTURES = [
  { name: "A", total: 100, refundedMinor: 6000, refundSettledMinor: 2000, refundOwedMinor: 3000 },
  { name: "B", total: 50, refundedMinor: 6000, refundSettledMinor: 6000, refundOwedMinor: 0 },
  { name: "C", total: 50, refundedMinor: 8000, refundSettledMinor: 2000, refundOwedMinor: 1000 },
  { name: "D", total: 100, refundedMinor: 5000, refundSettledMinor: 2000, refundOwedMinor: 3000 },
];

const money = (minor) => `${(minor / 100).toFixed(2)} EGP`;

const selfCheck = () => {
  let failures = 0;
  const check = (label, actual, wanted, compared) => {
    const ok = actual === wanted;
    if (!ok) failures += 1;
    console.log(`  ${ok ? "ok  " : "FAIL"} ${label}: ${actual}${ok ? "" : ` (wanted ${wanted})`}  ${compared}`);
  };

  for (const row of FIXTURES) {
    const ceiling = minorOf(row.refundSettledMinor) + minorOf(row.refundOwedMinor);
    check(
      `${row.name} double counted`,
      isDoubleCounted(row),
      row.name === "A" || row.name === "C",
      `refunded ${money(row.refundedMinor)} vs settled ${money(row.refundSettledMinor)} + owed ${money(row.refundOwedMinor)} = ${money(ceiling)}, owed ${money(row.refundOwedMinor)}`,
    );
    check(
      `${row.name} over total`,
      isOverTotal(row),
      row.name === "B" || row.name === "C",
      `refunded ${money(row.refundedMinor)} vs total ${row.total.toFixed(2)} EGP = ${money(totalMinorOf(row.total))}`,
    );
  }

  check("extended-json id", idOf({ $oid: "6b1a6dc03744edfe4feb93e6" }), "6b1a6dc03744edfe4feb93e6", "from { $oid }");
  check("string id", idOf("6b1a6dc03744edfe4feb93e6"), "6b1a6dc03744edfe4feb93e6", "from a plain string");
  console.log(failures === 0 ? "\nself-check: all predicates behave" : `\nself-check: ${failures} failure(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
};

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--self-check")) return selfCheck();

  const limitArg = args.indexOf("--limit");
  const limit = limitArg === -1 ? 20 : Number(args[limitArg + 1]) || 20;

  // `@prisma/client` directly, as the repo's other scripts do: plain node cannot load the
  // TypeScript prisma module in packages/libs.
  const { PrismaClient } = require("@prisma/client");
  const prisma = new PrismaClient();

  try {
    const scanned = await prisma.$runCommandRaw({
      aggregate: "orders",
      pipeline: [{ $count: "count" }],
      cursor: { batchSize: 10 },
    });
    const scannedCount = Number((scanned?.cursor?.firstBatch ?? [{ count: 0 }])[0]?.count ?? 0);

    const flagged = await prisma.$runCommandRaw({
      aggregate: "orders",
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $gt: [{ $ifNull: ["$refundOwedMinor", 0] }, 0] },
                { $ne: ["$refundStatus", "refunded"] },
                {
                  $gt: [
                    { $ifNull: ["$refundedMinor", 0] },
                    {
                      $add: [
                        { $ifNull: ["$refundSettledMinor", 0] },
                        { $ifNull: ["$refundOwedMinor", 0] },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
        {
          $project: {
            _id: 1,
            refundedMinor: 1,
            refundSettledMinor: 1,
            refundOwedMinor: 1,
            refundStatus: 1,
            total: 1,
          },
        },
      ],
      cursor: { batchSize: 1000 },
    });

    // The over-total arm reads the total as well, so the conversion happens here rather than in
    // the pipeline: `total` is EGP and the column is piastres, and a $expr comparing them raw
    // flags every row.
    const withTotals = await prisma.$runCommandRaw({
      aggregate: "orders",
      pipeline: [
        { $match: { $expr: { $gt: [{ $ifNull: ["$refundedMinor", 0] }, 0] } } },
        { $project: { _id: 1, refundedMinor: 1, total: 1 } },
      ],
      cursor: { batchSize: 1000 },
    });

    const rows = (flagged?.cursor?.firstBatch ?? []).map((row) => ({
      id: idOf(row._id),
      refundedMinor: minorOf(row.refundedMinor),
      refundSettledMinor: minorOf(row.refundSettledMinor),
      refundOwedMinor: minorOf(row.refundOwedMinor),
      refundStatus: row.refundStatus ?? null,
      total: Number(row.total ?? 0),
    }));

    const overTotal = (withTotals?.cursor?.firstBatch ?? [])
      .map((row) => ({ id: idOf(row._id), refundedMinor: minorOf(row.refundedMinor), total: Number(row.total ?? 0) }))
      .filter(isOverTotal);

    const excessMinor = rows.reduce(
      (sum, row) => sum + (row.refundedMinor - (row.refundSettledMinor + row.refundOwedMinor)),
      0,
    );

    console.log("refundedMinor double count, report only (nothing is written)");
    console.log(`orders scanned: ${scannedCount}`);
    console.log("");
    console.log(`1. above the obligation ceiling (repair population): ${rows.length} of ${scannedCount}`);
    console.log(`   total excess: ${(excessMinor / 100).toFixed(2)} EGP`);
    for (const row of rows.slice(0, limit)) {
      console.log(
        `   ${row.id}  refunded ${(row.refundedMinor / 100).toFixed(2)}  ` +
          `settled ${(row.refundSettledMinor / 100).toFixed(2)}  ` +
          `owed ${(row.refundOwedMinor / 100).toFixed(2)}  ` +
          `total ${row.total.toFixed(2)}  status ${row.refundStatus ?? "null"}`,
      );
    }
    if (rows.length > limit) console.log(`   ... ${rows.length - limit} more (--limit to print more)`);
    console.log("");
    console.log(
      `2. refunded above the order total (for review, not a repair population): ${overTotal.length} of ${scannedCount}`,
    );
    for (const row of overTotal.slice(0, limit)) {
      console.log(`   ${row.id}  refunded ${(row.refundedMinor / 100).toFixed(2)}  total ${row.total.toFixed(2)}`);
    }
    console.log("");
    process.exitCode = rows.length > 0 ? 1 : 0;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

// Run only when invoked, so the predicates above can be imported by a probe.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => {
    console.error("report failed:", error?.message ?? error);
    process.exitCode = 2;
  });
}

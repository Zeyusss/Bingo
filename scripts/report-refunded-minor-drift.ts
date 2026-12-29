#!/usr/bin/env -S npx ts-node
/// <reference types="node" />
// Report the orders whose `refundedMinor` column carries a figure its own log does not support.
//
// The heal that keeps the column and the log saying one thing fires on an append: `logConsistentBase`
// (order-events.ts) re-reads a `column`-provenance base from the log, and it is called only from the
// two append sites. A row that gains no event therefore keeps its stale snapshot for ever, and every
// reader that prices a figure from the column keeps believing it. That is why this pass needs no
// event at all: **a finder that waits for an append is the bug it exists to find.**
//
//   npx ts-node -r tsconfig-paths/register scripts/report-refunded-minor-drift.ts
//
// Population: orders whose `refundedMinor` is not null AND which carry at least one `order_events`
// row. The first condition is the shape this row is about; the second is what makes a fold possible
// at all - a row with no log has no account to compare the column against, and folding the identity
// would report every one of those rows as drift against a zero nobody ever wrote.
//
// Per row: fold the log, compare with the column, and split the disagreement by PROVENANCE rather
// than by the size of the delta:
//
//   - equal                     -> clean, counted, not listed;
//   - different, source `events` -> the log spoke, so a repair would be a cache refresh to a figure
//                                   the log supports: the writable set;
//   - different, source `column` or `none`
//                               -> the log is silent, and order-events.ts's own comment says the
//                                   column's figure "may be the only record of money that moved".
//                                   Writing a fold's zero over it would erase that record: the
//                                   read-only set.
//
// The two figures side by side are the whole product: they tell a reader whether a future write
// would be a refresh or a decision. This script writes nothing, and a spec asserts that with a db
// double whose update and updateMany throw.
//
// Exit 0 whatever it finds - this is a report, not a gate. It exits non-zero only when the pass
// could not run at all, because a crash is not a report.
import prisma from "@packages/libs/prisma";
import { readOrderLog } from "@packages/utils/order-log-rows";
import { foldLogState } from "@packages/utils/order-state";

/** How many orders one page asks for. Fixed, so two runs read the same pages in the same order. */
export const PAGE_SIZE = 200;

export type DriftRow = {
  orderId: string;
  /** What the column carries. */
  columnMinor: number;
  /** What the order's own log folds to. */
  foldedMinor: number;
  source: "events" | "column" | "none";
  /** Column minus fold, signed: positive is a column counting money the log does not have. */
  deltaMinor: number;
};

/**
 * Where the figure a row carries came from, by the same rule `refundedMinorSource` states: `events`
 * when an arm in the log moved it, `column` when no arm did and the order's own column carries the
 * figure, `none` when neither does.
 *
 * `none` cannot occur inside this report's population - the population requires a non-null column -
 * and it is here anyway, because the rule is the code's and not the query's: a later cut that widens
 * the population must not find this one silently answering `column` for a row that carries nothing.
 */
export const provenanceOf = (
  logMovedIt: boolean,
  columnMinor: number | null | undefined,
): DriftRow["source"] => {
  if (logMovedIt) return "events";
  return typeof columnMinor === "number" && Number.isFinite(columnMinor) ? "column" : "none";
};

/**
 * Which set a disagreement belongs to. The split is on provenance, never on the size of the delta: a
 * log that spoke is a cache to refresh, a log that is silent is a record nothing here may overwrite.
 */
export const driftSet = (
  provenance: DriftRow["source"],
  columnMinor: number,
  foldedMinor: number,
): "clean" | "writable" | "readOnly" => {
  if (columnMinor === foldedMinor) return "clean";
  return provenance === "events" ? "writable" : "readOnly";
};

export type DriftReport = {
  /** Orders read from the collection, before the log condition narrowed anything. */
  read: number;
  /**
   * Rows inside `read` that carry a column figure and no `order_events` at all. They are outside the
   * population rather than clean, and they are counted here so the printed line adds up: without it a
   * reader adding the four numbers gets a smaller total than `read` and no field to explain the gap.
   */
  noLog: number;
  clean: number;
  writable: DriftRow[];
  readOnly: DriftRow[];
};

type Options = {
  pageSize?: number;
  out?: (line: string) => void;
};

const signed = (value: number) => (value > 0 ? `+${value}` : String(value));

/**
 * Fold every order in the population and split what disagrees. Read-only by construction: the only
 * client calls this makes are `orders.findMany` and the log read, and the spec proves it.
 */
export const reportRefundedMinorDrift = async (
  db: any,
  { pageSize = PAGE_SIZE, out = (line: string) => process.stdout.write(`${line}\n`) }: Options = {},
): Promise<DriftReport> => {
  const report: DriftReport = { read: 0, noLog: 0, clean: 0, writable: [], readOnly: [] };
  let cursor: string | null = null;
  for (;;) {
    // Oldest first by id, one fixed page at a time: a report over a collection this size cannot read
    // it in one answer, and a cursor keeps two runs over a moving collection from double-reading.
    const page: { id: string; refundedMinor: number | null }[] = await db.orders.findMany({
      where: {
        refundedMinor: { not: null },
        ...(cursor === null ? {} : { id: { gt: cursor } }),
      },
      select: { id: true, refundedMinor: true },
      orderBy: { id: "asc" },
      take: pageSize,
    });
    if (!page || page.length === 0) break;
    for (const row of page) {
      report.read += 1;
      const events = await readOrderLog(db, row.id);
      // No log is outside the population, not a clean row: there is no account to compare against.
      // Counted on its own line so the summary adds up - `read` is what the query returned, and the
      // other three numbers describe only the rows that had an account to fold.
      if (!events || events.length === 0) {
        report.noLog += 1;
        continue;
      }
      const folded = foldLogState(events as Parameters<typeof foldLogState>[0]);
      if (!folded) continue;
      const columnMinor = Math.max(0, Math.round(Number(row.refundedMinor ?? 0)));
      // What the LOG says, without the column's fallback: comparing a figure the column supplied with
      // the column would call every silent row clean and the report would be empty by construction.
      const foldedMinor = Math.max(0, Math.round(Number(folded.fields.refundedMinor ?? 0)));
      // The provenance rides the folded STATE, not the record of which fields were determined: an arm
      // that moved the figure sets `refundedMinorSource: "events"` on the state it returns.
      const source = provenanceOf(folded.fields.refundedMinorSource === "events", row.refundedMinor);
      const set = driftSet(source, columnMinor, foldedMinor);
      if (set === "clean") {
        report.clean += 1;
        continue;
      }
      const entry: DriftRow = {
        orderId: row.id,
        columnMinor,
        foldedMinor,
        source,
        deltaMinor: columnMinor - foldedMinor,
      };
      if (set === "writable") report.writable.push(entry);
      else report.readOnly.push(entry);
    }
    cursor = page[page.length - 1].id;
    if (page.length < pageSize) break;
  }

  out(
    `refundedMinor drift: read ${report.read} (no log ${report.noLog}), clean ${report.clean}, writable ${report.writable.length}, read-only ${report.readOnly.length}`,
  );
  // The writable set first: it is the one a later cut can act on, and a reader scanning the output
  // should meet the rows it can repair before the rows it cannot.
  for (const row of report.writable) {
    out(
      `${row.orderId}  column ${row.columnMinor}  folded ${row.foldedMinor}  source ${row.source}  delta ${signed(row.deltaMinor)}  writable`,
    );
  }
  for (const row of report.readOnly) {
    out(
      `${row.orderId}  column ${row.columnMinor}  folded ${row.foldedMinor}  source ${row.source}  delta ${signed(row.deltaMinor)}  read-only`,
    );
  }
  return report;
};

if (require.main === module) {
  reportRefundedMinorDrift(prisma as any)
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      // A pass that could not run says so and exits non-zero: a report nobody could take is not a
      // report, and exiting 0 here would read as "no drift".
      process.stderr.write(`refundedMinor drift: the pass could not run - ${(error as Error)?.message}\n`);
      process.exit(1);
    });
}

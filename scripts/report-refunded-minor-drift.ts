#!/usr/bin/env -S npx ts-node
/// <reference types="node" />
// Report the orders whose refund figures disagree with their own log, and say which of the
// disagreements a repair may touch.
//
// The heal that keeps the column and the log saying one thing fires on an append: `logConsistentBase`
// (order-events.ts) re-reads a `column`-provenance base from the log, and it is called only from the
// two append sites. A row that gains no event therefore keeps its stale snapshot for ever, and every
// reader that prices a figure from the column keeps believing it. That is why this pass needs no
// event at all: **a finder that waits for an append is the bug it exists to find.**
//
//   npx ts-node -r tsconfig-paths/register scripts/report-refunded-minor-drift.ts
//
// TWO FIGURES CARRY THE SAME NAME, AND THE OLD REPORT COMPARED THEM.
//
// `orders.refundedMinor` is money committed: what the shop has promised to give back against this
// order's value, settled or not. The fold's `refundedMinor` is money that MOVED - it sums
// `refund_settled` amounts and nothing else - and `order-events-replay.ts` says in its own comment
// that the two must not be compared: "comparing the column against the fold compared committed
// against settled and reported the reservation model as drift. Nothing watches `refundedMinor` in
// this check and nothing should."
//
// So this pass compares the pair that means one thing on both sides: `orders.refundSettledMinor`,
// money that moved, against the fold's settled sum. That is the only comparison where a repair is a
// cache refresh, and the only column this pass ever proposes a figure for.
//
// The commitment column is still reported, because a figure nothing accounts for is a person's to
// read, but it is never given a repair. Three facts are read to place it:
//
//   - `refundOwedMinor`, the row's own statement of what a person still has to send;
//   - the log's `committedMinor`, the sum of `refund_committed` amounts it has not released;
//   - the log's `refund_unverified` amounts, read only on a row that still reads `unverified`: a
//     decision whose answer needed a provider read first reserves money on the column with no
//     commitment and no settle, and `refundOwedMinor` is written only for a hand payout, so without
//     this account every one of those rows prices as "a commitment nothing states" - the readOnly
//     band, which means a person has to decide, filled with rows that are right by construction;
//   - the order's `total`, the ceiling the column cannot pass. The writers cap the increment at the
//     room left (`recordRefundedMinor`), so a column above the total is not a stale cache - it is the
//     one state the cap exists to prevent.
//
// Population: orders whose `refundedMinor` is not null AND which carry at least one `order_events`
// row. The first condition is the shape this row is about; the second is what makes a fold possible
// at all - a row with no log has no account to compare the column against, and folding the identity
// would report every one of those rows as drift against a zero nobody ever wrote.
//
// Per row, the first of these that applies:
//
//   - the settled column and the settled fold disagree, and the log spoke -> `writable`: the marker
//     is a stale cache of a figure the log supports, and the repair writes `refundSettledMinor`.
//     A row carrying a reservation is not excluded: repairing the marker cannot erase the
//     commitment, because the commitment is the other column and this pass never writes it.
//   - the settled column and the settled fold disagree, and the log is silent -> `readOnly`: the
//     column's figure may be the only record of money that moved, and a fold's zero must not be
//     written over it.
//   - the commitment column disagrees with what the two accounts price -> `readOnly`. A commitment
//     is not a cache of anything, so the repair is a decision and belongs to a person.
//   - the accounts price more than the order's total and the column sits at the total -> `capped`.
//     Not drift and not clean: the excess is money that went back past this order's value, the
//     writers name it in a warning and a `refund_over_total` case event, and a reader of this report
//     should meet it. Nothing here proposes a repair: setting the column to the folded figure is
//     exactly the state the cap removes.
//   - everything else agrees -> `clean`, counted and not listed.
//
// The two figures side by side are the whole product: they tell a reader whether a future write
// would be a refresh, a decision, or a figure the order's own ceiling explains. This script writes
// nothing, and a spec asserts that with a db double whose update and updateMany throw.
//
// WHAT THIS OUTPUT IS FOR, AND THE ONE WAY IT MAKES THINGS WORSE.
//
// `writable` is a statement about provenance, not an action. The provenance is `events`, so the log
// already carries the figure and the column can be rebuilt from the fold without a new event - the
// mechanism is there, and no script does it (see the list below). This pass does not either: it
// writes nothing, and a spec asserts that with a db double whose every write throws. Without that
// sentence, `writable` reads as "this run writes it", which is the opposite of true.
//
// The writable line does name the column and the figure it would take - `repair refundSettledMinor
// to 5000` - because a person has to see the drift before they can decide anything about it. It is a
// proposal for a repair and not a value to type into anything: the figure is the fold's, and a
// figure a person types is a claim the log does not carry.
//
// That is the limit of this output, and the reason this header exists: a person reads the read-only
// set, sees the column says 12000 where the log says 10000, and writes 10000 into the column by
// hand. The column then carries a figure no append describes - the defect this pass was built to
// find, created by this pass's own output. So three sentences, and they are the rule, not a note:
//
//   - the fold is the account and the column is the claim;
//   - a hand-written figure is the defect and not the repair;
//   - the only supported repair is an append that records money the log does not already carry.
//
// That last clause is narrower than it first reads, and the narrowing is the point: on a writable
// row the log ALREADY carries the figure - that is what `writable` means - so an append written to
// "repair" one of these rows adds money the fold already counts and pushes the column further
// behind. The append is for money the account does not have, which is a different row and a
// different cut.
//
// What does not repair these rows, said here so nobody reaches for it:
//
//   - `scripts/repair-refunded-minor.js` repairs the commitment column, `refundedMinor`. Its own
//     header says it does not touch `refundSettledMinor`, and its population is the commitment, not
//     this marker;
//   - `scripts/backfill-refund-settled.js` is a one-time status-rule backfill for markers that are
//     absent or zero - a row whose status already says "refunded" gets the committed total - and not
//     a rebuild of the fold;
//   - `scripts/backfill-refund-owed.js` fills an absent marker from a payout ledger row, and only
//     when it flips a case that has already settled. It fills a blank; it does not compare a marker
//     against the fold, and it cannot repair a row this report lists as writable.
//
// Those are the three scripts that touch this column or the one beside it, checked rather than
// remembered: two of them write the marker and only ever to fill a blank, and the third repairs the
// commitment. There is no supported rebuild of this column today, and where that is the answer this
// header says so rather than implying that one of the three will do it.
//
// Nothing runs this. It is manual by design - no `ci.yml` step and no schedule - because a pass that
// prints drift and writes nothing needs a person to read it, and a schedule would produce a daily
// artefact nobody opens. Nobody should wait for a run that is not coming. There is no `--json`
// either, until someone wants to diff two runs; that day it is one flag, not a redesign.
//
// Exit 0 whatever it finds - this is a report, not a gate. It exits non-zero only when the pass
// could not run at all, because a crash is not a report.
import prisma from "@packages/libs/prisma";
import { readOrderLog } from "@packages/utils/order-log-rows";
import { foldLogState } from "@packages/utils/order-state";
import { orderTotalMinorOf } from "@packages/utils/order-total-minor";

/** How many orders one page asks for. Fixed, so two runs read the same pages in the same order. */
export const PAGE_SIZE = 200;

export type DriftRow = {
  orderId: string;
  /** What the commitment column carries (`orders.refundedMinor`). */
  columnMinor: number;
  /** What the settled column carries (`orders.refundSettledMinor`), or null when it holds nothing. */
  settledColumnMinor: number | null;
  /** What the order's own log says moved (the fold's `refundedMinor`). */
  foldedMinor: number;
  /** What the log says is promised and not moved (the fold's `committedMinor`), or null when unpriced. */
  committedFoldedMinor: number | null;
  /** Money the row says is promised and has not moved: the row's own debt, or what its two columns say. */
  reservationMinor: number;
  /**
   * The log's `refund_unverified` amounts on a row that still reads `unverified`, or null on every
   * other row. The third account the commitment column is priced against.
   */
  unverifiedMovedMinor: number | null;
  /** The order's total in minor units, when it prices one. The ceiling the column cannot pass. */
  ceilingMinor: number | null;
  source: "events" | "column" | "none";
  /** Column minus fold, signed: positive is a column counting money the log does not have. */
  deltaMinor: number;
  /** The part of the two accounts that is past the order's total. Zero unless the row is capped. */
  excessMinor: number;
  /** The column a `writable` row's repair would write. Absent on every other set. */
  repairsColumn?: "refundSettledMinor";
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

/** The figures a row's classification is decided from, each one read rather than inferred twice. */
export type DriftInput = {
  source: DriftRow["source"];
  columnMinor: number;
  settledColumnMinor: number | null;
  foldedMinor: number;
  committedFoldedMinor: number | null;
  owedMinor: number | null;
  ceilingMinor: number | null;
  /** The log's `refund_unverified` amounts, read only on a row that still reads `unverified`. */
  unverifiedMovedMinor: number | null;
};

/**
 * Which set a row belongs to. The split is on what each figure MEANS, never on the size of the
 * delta: a marker that is behind its log is a cache to refresh, a commitment that disagrees with its
 * accounts is a decision, and a figure the order's own ceiling explains is neither.
 */
export const driftSet = (
  input: DriftInput,
): "clean" | "writable" | "capped" | "readOnly" => {
  const settledColumn = input.settledColumnMinor ?? 0;
  // The one comparison that is like for like: money that moved, column against log.
  if (settledColumn !== input.foldedMinor) {
    return input.source === "events" ? "writable" : "readOnly";
  }
  // What is promised and has not moved. The row states it twice - as the debt a person still has to
  // send, and as the distance between its own two columns - and the log states it twice more, once as
  // a commitment and once as money a decision reserved that nobody has been able to read at the
  // provider. The largest of them, because any one saying so is enough for the column to carry it.
  //
  // The unverified figure is the third account and the reason this pass stopped calling every
  // unverified row a person's decision: `refundOwedMinor` is written only for a hand payout, so a
  // decision that landed on `unverified` states nothing owed, and the money it reserved on the column
  // had no account at all - the row read as a commitment nothing states.
  const statedMinor = Math.max(
    input.owedMinor ?? 0,
    input.committedFoldedMinor ?? 0,
    input.unverifiedMovedMinor ?? 0,
  );
  const inferredMinor = Math.max(0, input.columnMinor - settledColumn);
  const reservationMinor = Math.max(statedMinor, inferredMinor);
  // A figure nothing states is a person's to read: the log never moved it and the row never said
  // what is owed, so the column may be the only record of money that really went back.
  if (statedMinor === 0 && inferredMinor > 0) return "readOnly";
  // What the two accounts price for the commitment column, and never past the order's own value.
  const pricedMinor = input.foldedMinor + reservationMinor;
  const expectedMinor =
    input.ceilingMinor === null ? pricedMinor : Math.min(pricedMinor, input.ceilingMinor);
  if (input.columnMinor !== expectedMinor) return "readOnly";
  // The ceiling is what bound the column: the excess is money past the order's value, and a repair
  // that wrote the folded figure would put the column back above the total.
  return input.ceilingMinor !== null && pricedMinor > input.ceilingMinor ? "capped" : "clean";
};

export type DriftReport = {
  /** Orders read from the collection, before the log condition narrowed anything. */
  read: number;
  /**
   * Rows inside `read` that carry a column figure and no `order_events` at all. They are outside the
   * population rather than clean, and they are counted here so the printed line adds up: without it a
   * reader adding the numbers gets a smaller total than `read` and no field to explain the gap.
   */
  noLog: number;
  clean: number;
  /** The settled marker is behind its log. The repair writes `refundSettledMinor`, never the column. */
  writable: DriftRow[];
  /** The column is at the order's total and the accounts price more. No repair is proposed. */
  capped: DriftRow[];
  /** A disagreement a person decides: the log is silent, or a commitment disagrees with its accounts. */
  readOnly: DriftRow[];
};

type Options = {
  pageSize?: number;
  out?: (line: string) => void;
};

const signed = (value: number) => (value > 0 ? `+${value}` : String(value));

/** The settled column, read as the figure it is: absent is "nothing written", not a zero it holds. */
const settledColumnOf = (value: unknown): number | null =>
  value === null || value === undefined ? null : Math.max(0, Math.round(Number(value)));

/** A figure the fold may carry as null, which is "no commitment priced" rather than zero. */
const figureOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Math.max(0, Math.round(Number(value)));

/**
 * Fold every order in the population and split what disagrees. Read-only by construction: the only
 * client calls this makes are `orders.findMany` and the log read, and the spec proves it.
 */
export const reportRefundedMinorDrift = async (
  db: any,
  { pageSize = PAGE_SIZE, out = (line: string) => process.stdout.write(`${line}\n`) }: Options = {},
): Promise<DriftReport> => {
  const report: DriftReport = {
    read: 0,
    noLog: 0,
    clean: 0,
    writable: [],
    capped: [],
    readOnly: [],
  };
  let cursor: string | null = null;
  for (;;) {
    // Oldest first by id, one fixed page at a time: a report over a collection this size cannot read
    // it in one answer, and a cursor keeps two runs over a moving collection from double-reading.
    const page: {
      id: string;
      refundedMinor: number | null;
      refundSettledMinor: number | null;
      refundOwedMinor: number | null;
      refundStatus: string | null;
      total: number | null;
    }[] = await db.orders.findMany({
      where: {
        refundedMinor: { not: null },
        ...(cursor === null ? {} : { id: { gt: cursor } }),
      },
      // Every column the classification reads, selected here: a figure the query did not ask for
      // would reach the split as "nothing written" and be classified as a row that holds nothing.
      select: {
        id: true,
        refundedMinor: true,
        refundSettledMinor: true,
        refundOwedMinor: true,
        // The status, because the third account is only this row's to price on one arm: a
        // `refund_unverified` amount on a row that has since moved on is history, not a debt.
        refundStatus: true,
        total: true,
      },
      orderBy: { id: "asc" },
      take: pageSize,
    });
    if (!page || page.length === 0) break;
    for (const row of page) {
      report.read += 1;
      const events = await readOrderLog(db, row.id);
      // No log is outside the population, not a clean row: there is no account to compare against.
      // Counted on its own line so the summary adds up - `read` is what the query returned, and the
      // other numbers describe only the rows that had an account to fold.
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
      const committedFoldedMinor = figureOrNull(folded.fields.committedMinor);
      const settledColumnMinor = settledColumnOf(row.refundSettledMinor);
      const owedMinor = figureOrNull(row.refundOwedMinor);
      // The third account, read off the log and only while the row still reads `unverified`.
      const unverifiedMovedMinor =
        String(row.refundStatus ?? "").trim().toLowerCase() === "unverified"
          ? (events as any[]).reduce((sum, event) => {
              if (event?.kind !== "refund_unverified") return sum;
              const amount = Number(event?.data?.amountMinor);
              return sum + (Number.isFinite(amount) ? Math.max(0, Math.round(amount)) : 0);
            }, 0)
          : null;
      // The order's own ceiling, and null when its total prices nothing: a total of zero or below, or
      // one that is not a number, is not a limit any writer applied.
      const totalMinor = orderTotalMinorOf(row.total);
      const ceilingMinor = Number.isFinite(totalMinor) && totalMinor > 0 ? totalMinor : null;
      // The provenance rides the folded STATE, not the record of which fields were determined: an arm
      // that moved the figure sets `refundedMinorSource: "events"` on the state it returns.
      const source = provenanceOf(folded.fields.refundedMinorSource === "events", row.refundedMinor);
      const set = driftSet({
        source,
        columnMinor,
        settledColumnMinor,
        foldedMinor,
        committedFoldedMinor,
        owedMinor,
        ceilingMinor,
        unverifiedMovedMinor,
      });
      if (set === "clean") {
        report.clean += 1;
        continue;
      }
      const reservationMinor = Math.max(
        owedMinor ?? 0,
        committedFoldedMinor ?? 0,
        unverifiedMovedMinor ?? 0,
        Math.max(0, columnMinor - (settledColumnMinor ?? 0)),
      );
      const pricedMinor = foldedMinor + reservationMinor;
      const entry: DriftRow = {
        orderId: row.id,
        columnMinor,
        settledColumnMinor,
        foldedMinor,
        committedFoldedMinor,
        reservationMinor,
        unverifiedMovedMinor,
        ceilingMinor,
        source,
        deltaMinor: columnMinor - foldedMinor,
        excessMinor:
          ceilingMinor === null ? 0 : Math.max(0, pricedMinor - ceilingMinor),
        ...(set === "writable" ? { repairsColumn: "refundSettledMinor" as const } : {}),
      };
      if (set === "writable") report.writable.push(entry);
      else if (set === "capped") report.capped.push(entry);
      else report.readOnly.push(entry);
    }
    cursor = page[page.length - 1].id;
    if (page.length < pageSize) break;
  }

  out(
    `refundedMinor drift: read ${report.read} (no log ${report.noLog}), clean ${report.clean}, writable ${report.writable.length}, capped ${report.capped.length}, read-only ${report.readOnly.length}`,
  );
  // The writable set first: it is the one a later cut can act on, and a reader scanning the output
  // should meet the rows it can repair before the rows it cannot. Every line carries both pairs, so a
  // row with a second disagreement on it is still visible under the set it landed in.
  for (const row of report.writable) {
    out(
      `${row.orderId}  column ${row.columnMinor}  settled column ${row.settledColumnMinor ?? "not written"}  folded ${row.foldedMinor}  reservation ${row.reservationMinor}  delta ${signed(row.deltaMinor)}  writable (repair refundSettledMinor to ${row.foldedMinor})`,
    );
  }
  for (const row of report.capped) {
    out(
      `${row.orderId}  column ${row.columnMinor}  settled column ${row.settledColumnMinor ?? "not written"}  folded ${row.foldedMinor}  reservation ${row.reservationMinor}  ceiling ${row.ceilingMinor}  excess +${row.excessMinor}  capped (the column is at the order's total)`,
    );
  }
  for (const row of report.readOnly) {
    out(
      `${row.orderId}  column ${row.columnMinor}  settled column ${row.settledColumnMinor ?? "not written"}  folded ${row.foldedMinor}  reservation ${row.reservationMinor}${row.unverifiedMovedMinor === null ? "" : `  unverified ${row.unverifiedMovedMinor}`}  delta ${signed(row.deltaMinor)}  read-only (a person decides)`,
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

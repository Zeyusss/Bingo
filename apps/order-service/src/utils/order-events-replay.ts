// Does every order's log still say what its columns say?
//
// The order's facts live in `order_events`, append-only. The columns a screen
// reads today (`orders.status`, `orders.deliveryStatus`) are the projection of
// those rows, written by exactly one function (utils/order-events.ts). A
// projection that drifts from its log is money: `status: "Paid"` gates a seller's
// earning credit and `deliveryStatus: "Delivered"` gates the refund cap, so a row
// whose column says one thing and whose events say another pays the wrong person
// or refuses a refund that is owed.
//
// This folds each order's log with the one definition of the projection
// (packages/utils/order-state.ts, `deriveOrderStateWithDetermined`) and compares the answer
// to the columns. It is read-only and it is used twice: by the nightly job
// (jobs/order-events-replay.schedule.ts), which records the outcome where a
// person sees it, and by scripts/order-events-replay.ts, which prints it for a
// person asking about one order.
//
// Three answers, not two, and the third is why the fold reports what it decided. A column
// that disagrees with a log that named the field is a contradiction (`status`,
// `deliveryStatus`). A column that carries a value while no event in the log has ever named
// the field is `log-silent`: the log never spoke, so nothing disagrees, and the row is the
// one shape that can point at a write that recorded no event. Reading the second as the
// first, as this check did until row 2176, reports "the log says null" about a log that says
// nothing at all, and a stack full of rows written before the chain existed reads as a
// defect in the fold.
//
// What it can and cannot see: it compares the three columns the projection owns
// today (`status`, `deliveryStatus`, `refundedMinor`). `refundStatus` is still
// written by paths that record no event yet, so a disagreement there would be a
// finding about the missing event rather than about a drifted column, and cut 1
// does not claim it. The structural checks below cover the log itself - a hole in `seq`, a
// seq past `stateVersion`, a stateVersion with no events behind it - because a
// fold over a log with a hole in it answers confidently and wrongly.
import { deriveOrderStateWithDetermined, readOrderStateProjection } from "@packages/utils/order-state";

/**
 * The one historical shape this check tolerates, and the reason it needs no date.
 *
 * Before the order axis owned the ending, a cancellation overwrote `orders.deliveryStatus`
 * with "Cancelled" in the same update that wrote the status, so the column said where the
 * parcel got to or that the order ended, never both. The fold no longer writes that word
 * there, which leaves every row cancelled before the change holding a column the log does not
 * agree with - and a check that reported all of them would be reporting its own history.
 *
 * The tolerance is anchored on the fact the check is comparing against, not on a date:
 * `derived.wasCancelled` is true, the column reads "Cancelled", and that is a stale-but-
 * consistent value rather than a disagreement. A row whose log carries no cancellation but
 * whose column says "Cancelled" still reds, because the fold answers `wasCancelled` false -
 * that is the disagreement worth finding, and no date was ever what scoped it.
 *
 * This allowance is permanent, and that word is the point. Nothing rewrites a historically
 * cancelled order, so the rows it covers will still be there next year and the allowance is
 * not a migration shim waiting to be deleted. Nor is it a general tolerance: it names one
 * column, one value, and one cause, and any other disagreement is still a finding. If it ever
 * reads as temporary, the next person removes it and the nightly fills with findings from a
 * population that cannot be fixed; if it ever reads as general, someone widens it and a writer
 * that regresses goes unreported.
 *
 * There was a date here, and it was wrong the hour it was written: it said no writer puts that
 * word in that column after 2026-12-13T14:40Z, while the running writer still did, so every
 * order cancelled between that minute and this landing would have been reported as drift. A
 * time cutoff on a reader is a proxy for a fact about a writer, and it is wrong for exactly
 * the window between authoring and deploy. What keeps the bad write from coming back is a case
 * on the writer (tests/unit/order-events-replay-drift.spec.ts), not a constant in this file.
 * If a bound is ever wanted again it should be a deploy marker read from the deployed build.
 */

/**
 * The one line the nightly logs about a page of findings, and the counts in it.
 *
 * A contradiction is the log and the column disagreeing about what happened. `refundedMinor`
 * is one of the columns the projection owns now, and it used to fall through both named kinds
 * into "structural" - which in this file means a hole in `seq` or a `seq` past `stateVersion`.
 * So one drifted refund figure told an operator to go and repair a log that was fine.
 *
 * It lives here rather than in the schedule so it can be driven: importing the job starts a
 * scheduler, and a rule that decides what an operator is told should not be untestable for
 * that reason.
 */
export const summariseReplayFindings = (
  findings: ProjectionDrift[],
  namedLimit = 10,
): { contradicting: number; silent: number; structural: number; summary: string } => {
  const contradictingKinds = new Set(["status", "deliveryStatus", "refundedMinor"]);
  const contradicting = findings.filter((finding) => contradictingKinds.has(finding.kind)).length;
  const silent = findings.filter((finding) => finding.kind === "log-silent").length;
  const structural = findings.length - contradicting - silent;
  const named = findings.slice(0, namedLimit).map((finding) => `${finding.orderId}:${finding.kind}`);
  const summary = `${findings.length} order(s) do not match their log: ${contradicting} contradicting it, ${silent} whose log never named the column, ${structural} structural - ${named.join(", ")}${
    findings.length > namedLimit ? `, and ${findings.length - namedLimit} more` : ""
  }`;
  return { contradicting, silent, structural, summary };
};

export type ProjectionDrift = {
  orderId: string;
  kind:
    | "status"
    | "deliveryStatus"
    | "refundedMinor"
    | "log-silent"
    | "seq-gap"
    | "seq-past-version"
    | "events-without-version"
    | "projection-disagrees"
    | "projection-stale";
  column?: string | null;
  derived?: string | null;
  detail: string;
  lastEvent?: { seq: number; kind: string; at: string | null; actorType: string | null } | null;
};

export type ProjectionReplay = {
  orders: number;
  compared: number;
  findings: ProjectionDrift[];
};

export type ReplayOptions = {
  /** Stop after this many orders. Omitted means every order. */
  limit?: number;
  /** One order, with its log. */
  orderId?: string;
};

export const findProjectionDrift = async (db: any, options: ReplayOptions = {}): Promise<ProjectionReplay> => {
  const orders: any[] = await db.orders.findMany({
    where: options.orderId ? { id: options.orderId } : {},
    select: {
      id: true,
      status: true,
      deliveryStatus: true,
      stateVersion: true,
      lastEventAt: true,
      stateProjection: true,
      // The committed refund figure. It is the reservation a refund writes before any money
      // moves, and it was the one projection column this check never read: `refundedMinor`
      // appears below only as a field of the cached SNAPSHOT compared against the fold, so a
      // writer that moved the column without an event, or an event whose fold disagrees with
      // the column, was invisible to the nightly. Every screen that prices a refund reads it.
      refundedMinor: true,
    },
    orderBy: { id: "asc" },
    ...(options.limit ? { take: options.limit } : {}),
  });

  if (orders.length === 0) return { orders: 0, compared: 0, findings: [] };

  // One read for the whole page, then grouped in memory: a per-order query turns a
  // replay of a large table into a round trip per row, which is how a nightly check
  // becomes the thing that times out instead of the thing that finds drift.
  const events: any[] = await db.order_events.findMany({
    where: { orderId: { in: orders.map((order) => order.id) } },
    select: { id: true, orderId: true, seq: true, at: true, kind: true, actorType: true, data: true },
    orderBy: [{ orderId: "asc" }, { seq: "asc" }],
  });

  const byOrder = new Map<string, any[]>();
  for (const event of events) {
    const list = byOrder.get(event.orderId) ?? [];
    list.push(event);
    byOrder.set(event.orderId, list);
  }

  const findings: ProjectionDrift[] = [];
  let compared = 0;

  for (const order of orders) {
    const log = byOrder.get(order.id) ?? [];
    // The fold, plus which fields it actually decided. A state alone cannot tell a column
    // that disagrees with the log from a column the log has never mentioned: both arrive as
    // a null on one side, and the two are different findings.
    const folded = deriveOrderStateWithDetermined(log as any);
    const derived = folded ? folded.state : null;
    const newest = log.length ? log[log.length - 1] : null;
    const lastEvent = newest
      ? {
          seq: Number(newest.seq),
          kind: String(newest.kind),
          at: newest.at ? new Date(newest.at).toISOString() : null,
          actorType: newest.actorType ?? null,
        }
      : null;

    // The columns the projection owns. An order with no events at all is not a
    // disagreement: rows written before the chain existed have no log, and
    // `stateVersion: 0` is exactly how they say so.
    if (derived) {
      compared += 1;
      for (const field of ["status", "deliveryStatus"] as const) {
        const column = order[field] ?? null;
        const fromLog = derived[field] ?? null;
        if (column === fromLog) continue;
        // A column that carries a value while no event in this order's log has ever named
        // the field is not a disagreement: the log never spoke. Reported as its own kind,
        // because it is the one shape that can point at a write that recorded no event - a
        // row seeded straight into the collection, or a path that moved the column without
        // the chain. Calling it a contradiction, as this check did, asserts that the log
        // says something it does not say, and reads as a defect in the fold.
        if (column !== null && folded?.determined[field] !== true) {
          findings.push({
            orderId: order.id,
            kind: "log-silent",
            column,
            derived: null,
            detail: `orders.${field} is ${JSON.stringify(column)} and no event in this order's log has ever named its ${field}`,
            lastEvent,
          });
          continue;
        }
        // The one historical shape this check tolerates: the log ends the order and the column
        // still carries the word a cancellation used to write there. Anchored on the fold's own
        // fact rather than on when the write stopped - see the note above.
        if (field === "deliveryStatus" && derived.wasCancelled && column === "Cancelled") continue;
        findings.push({
          orderId: order.id,
          kind: field,
          column,
          derived: fromLog,
          detail: `orders.${field} is ${JSON.stringify(column)} and the log says ${JSON.stringify(fromLog)}`,
          lastEvent,
        });
      }

      // The committed refund figure, compared on its own rather than as a third name in the
      // loop above, because the two sides do not start from the same place: `refundedMinor`
      // starts at 0 in EMPTY_ORDER_STATE while the two state columns start null, so an order
      // with no refunds reads null in the column and 0 in the fold - agreement, not drift.
      // Both sides are read as numbers for that reason. It was never compared at all before
      // this: `refundedMinor` appeared below only as a field of the cached SNAPSHOT, so the
      // column every refund path prices from was the one column the nightly did not read.
      // A figure the log never named is log-silent, not a contradiction - the same rule the
      // two state columns use.
      const refundedColumnRaw = order.refundedMinor ?? null;
      const refundedWritten = refundedColumnRaw !== null;
      const refundedColumn = Number(refundedColumnRaw ?? 0);
      const refundedFold = Number((derived as any).refundedMinor ?? 0);
      const refundedNamed = folded?.determined.refundedMinor === true;
      // The row's own words for the column. `String(null)` renders an absent field as "0", so
      // an operator would read "orders.refundedMinor is 0 and the log says 5000", open the row,
      // find nothing there, and spend the next ten minutes on the difference - on the one line
      // whose job is to be believed. A null says it is not written, because that is what the row
      // holds.
      const columnWords = refundedWritten ? `is ${refundedColumn}` : "is not written on this order";
      if (refundedColumn !== refundedFold) {
        if (refundedWritten && !refundedNamed) {
          findings.push({
            orderId: order.id,
            kind: "log-silent",
            column: String(refundedColumn),
            derived: null,
            detail: `orders.refundedMinor ${columnWords} and no event in this order's log has ever named its refundedMinor`,
            lastEvent,
          });
        } else {
          findings.push({
            orderId: order.id,
            kind: "refundedMinor",
            column: refundedWritten ? String(refundedColumn) : null,
            derived: String(refundedFold),
            detail: `orders.refundedMinor ${columnWords} and the log says ${refundedFold}`,
            lastEvent,
          });
        }
      } else if (refundedNamed && !refundedWritten) {
        // The mirror of log-silent, and it closes the pair: an event that decided the figure
        // with no projection write behind it. The two sides agree numerically - the log says 0
        // and the column says nothing - so nothing above fires, and the missing write is
        // exactly what a comparison of values cannot see on its own.
        findings.push({
          orderId: order.id,
          kind: "refundedMinor",
          column: null,
          derived: String(refundedFold),
          detail: `orders.refundedMinor is not written on this order and the log names ${refundedFold}, so the projection never wrote the field the log decided`,
          lastEvent,
        });
      }

      // The snapshot the screens may read instead of folding. It is the same fold cached
      // on the row, so the log is what it must equal - this is the comparison that has to
      // exist while both a column and a log are in use, because two sources with no
      // comparison is how the drift comes back. A snapshot stamped with a version the row
      // no longer carries is not a wrong state: it is a fold taken at another position,
      // and every reader refuses it, so it is named as that rather than as drift.
      const stored = readOrderStateProjection(order.stateProjection);
      if (stored) {
        const version = Number(order.stateVersion ?? 0);
        if (stored.version !== version) {
          findings.push({
            orderId: order.id,
            kind: "projection-stale",
            column: String(version),
            derived: String(stored.version),
            detail: `the state snapshot was taken at version ${stored.version} and the row is at ${version}; readers fall back to the log`,
            lastEvent,
          });
        } else {
          for (const field of [
            "status",
            "deliveryStatus",
            "moneyState",
            "paymentTerms",
            "refundedMinor",
            "problemOpen",
            "problemResolved",
            "caseOpen",
          ] as const) {
            const fromSnapshot = (stored as any)[field] ?? null;
            const fromFold = (derived as any)[field] ?? null;
            if (fromSnapshot !== fromFold) {
              findings.push({
                orderId: order.id,
                kind: "projection-disagrees",
                column: JSON.stringify(fromSnapshot),
                derived: JSON.stringify(fromFold),
                detail: `the state snapshot says ${field} ${JSON.stringify(fromSnapshot)} and the log says ${JSON.stringify(fromFold)}`,
                lastEvent,
              });
            }
          }
        }
      }
    } else if (Number(order.stateVersion ?? 0) > 0) {
      findings.push({
        orderId: order.id,
        kind: "events-without-version",
        column: String(order.stateVersion),
        derived: null,
        detail: `stateVersion is ${order.stateVersion} but no event carries this order`,
        lastEvent: null,
      });
    }

    // The log's own shape. `seq` is the stateVersion the projection write landed
    // on, so a page of events must run 1..n with no hole, and its highest seq must
    // not be past the stateVersion the row reports - a column that moved without an
    // event leaves the version ahead of the log.
    const seqs = log.map((event) => Number(event.seq)).sort((a, b) => a - b);
    const highest = seqs.length ? seqs[seqs.length - 1] : 0;
    const version = Number(order.stateVersion ?? 0);
    if (highest > version) {
      findings.push({
        orderId: order.id,
        kind: "seq-past-version",
        column: String(version),
        derived: String(highest),
        detail: `an event carries seq ${highest} and stateVersion is ${version}`,
        lastEvent,
      });
    }
    const hole = seqs.findIndex((seq, index) => index > 0 && seq !== seqs[index - 1] + 1);
    if (hole > 0) {
      findings.push({
        orderId: order.id,
        kind: "seq-gap",
        column: null,
        derived: null,
        detail: `seq ${seqs[hole - 1]} is followed by ${seqs[hole]}; the log has a hole`,
        lastEvent,
      });
    }
  }

  return { orders: orders.length, compared, findings };
};

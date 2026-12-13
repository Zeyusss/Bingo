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
// What it can and cannot see: it compares only the two columns the projection
// owns today (`status`, `deliveryStatus`). `refundStatus` is still written by
// paths that record no event yet, so a disagreement there would be a finding
// about the missing event rather than about a drifted column, and cut 1 does not
// claim it. The structural checks below cover the log itself - a hole in `seq`, a
// seq past `stateVersion`, a stateVersion with no events behind it - because a
// fold over a log with a hole in it answers confidently and wrongly.
import { deriveOrderStateWithDetermined, isCancellationEvent, readOrderStateProjection } from "@packages/utils/order-state";

/**
 * The last day a writer could put "Cancelled" into the delivery column.
 *
 * Before the order axis owned the ending, a cancellation overwrote `orders.deliveryStatus`
 * with "Cancelled" in the same update that wrote the status, so the column said where the
 * parcel got to or that the order ended, never both. The fold no longer writes that word
 * there, which leaves every row cancelled before the change holding a column the log does
 * not agree with - and a check that reported all of them would be reporting its own history.
 *
 * So the disagreement is tolerated for exactly one shape: the log ends the order, the column
 * reads "Cancelled", and the cancellation is older than this date. A row cancelled after it
 * is a finding, because by then no writer puts that word in that column - which is what keeps
 * this a bound rather than a blanket "the column may disagree". The date is a constant and
 * not a clock: a cutoff read from `Date.now()` moves every day, and no case could pin either
 * side of it.
 *
 * This allowance is permanent, and that word is the point. Nothing rewrites a historically
 * cancelled order, so the rows it covers will still be there next year and the allowance is
 * not a migration shim waiting to be deleted. Nor is it a general tolerance: it names one
 * column, one value, and one cause, and any other disagreement is still a finding. If it ever
 * reads as temporary, the next person removes it and the nightly fills with findings from a
 * population that cannot be fixed; if it ever reads as general, someone widens it and a
 * writer that regresses after the cutoff goes unreported.
 */
export const LEGACY_DELIVERY_CANCELLED_BEFORE = new Date("2026-12-13T14:40:00.000Z");

/** The newest event in this log that ended the order, or null. */
const newestCancellation = (log: readonly any[]): any | null => {
  for (let i = log.length - 1; i >= 0; i -= 1) {
    if (isCancellationEvent(log[i] as any)) return log[i];
  }
  return null;
};

export type ProjectionDrift = {
  orderId: string;
  kind:
    | "status"
    | "deliveryStatus"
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
        // The one historical shape this check tolerates, and the reason it can still say no:
        // a cancellation used to write "Cancelled" into this column, so a row cancelled
        // before that stopped is a disagreement with its own history rather than with the
        // fold. The bound is the cancellation's own date, not the column's value - a row
        // cancelled after the cutoff that still carries the word is a writer that regressed,
        // and it is reported.
        if (field === "deliveryStatus" && derived.wasCancelled && column === "Cancelled") {
          const ended = newestCancellation(log);
          const endedAt = ended?.at ? new Date(ended.at) : null;
          if (endedAt && endedAt.getTime() < LEGACY_DELIVERY_CANCELLED_BEFORE.getTime()) continue;
        }
        findings.push({
          orderId: order.id,
          kind: field,
          column,
          derived: fromLog,
          detail: `orders.${field} is ${JSON.stringify(column)} and the log says ${JSON.stringify(fromLog)}`,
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

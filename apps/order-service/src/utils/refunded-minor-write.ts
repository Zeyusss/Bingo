import type { Prisma } from "@prisma/client";
import { sameNumberAsRead } from "./order-refund-record";

// The one place an order's committed refund figure is written, and the two refusals that make it
// worth having.
//
// `orders.refundedMinor` is money COMMITTED to a refund: it rises when a decision or a payout
// reserves an amount, and it falls when a reservation comes back off.
//
// Where it is written, by reading the tree rather than by counting a name, and named the way the
// census keys its own list - the file, the enclosing function, and the statement the write is -
// rather than by line. A number does not belong here for two reasons. This file said "eleven
// statements across five files" and that count was quoted back as the census of the column, while
// the guard's five lowering sites were a different population that neither contained nor was
// contained by it. And a line number moves: the sixteen citations this list carried were each
// checked against the tree once, and seven still landed on the statement they name, six landed
// inside the right statement on the wrong line, and three pointed outside it entirely - a comment
// or an unrelated line, one of them 251 lines away. That header had drifted twice in one night
// before the check: once when the code moved, and once when a comment was inserted three thousand
// lines above it. Naming a site by file and function gives a reader the same key the census uses,
// so this list and `scripts/check-refunded-minor-writes.js` agree by construction rather than by
// luck.
//
//   - Routed: `decideCase` in `case-decision.ts` and `releaseRefundedMinor` in
//     `order-refund-record.ts`, the two lowering sites whose claim is a read inside the caller's
//     transaction, whose floor is the row's own marker, and whose `data` carries no marker.
//   - Cannot route at all, because the figure is an increment: `recordRefundedMinor`'s
//     `{ increment: committedMinor }` and `raiseRefundedMinorToTotal`'s `{ increment:
//     differenceMinor }`, both in `order-refund-record.ts`. This writer takes a number, so routing
//     one would convert an add into a read and set.
//   - Cannot route at all, because there is no transaction to open and no claim to state: `main` in
//     `scripts/repair-refunded-minor.js`, the hand-run repair tool. It recomputes the column from
//     the ledger for the rows a person names, writes the figure its own `writeWhere(order)` guards
//     on the row it read, and exits non-zero when a row moved. Nothing else runs in a transaction
//     with it and the claim its `where` carries is the read it made moments earlier in the same
//     script, which this writer cannot reproduce from inside a caller's transaction. It is named
//     here because a census of the column found it and this list did not: a list that reads as
//     complete and is not is worse than no list. It is also the only writer of this column that
//     leaves the order's log untouched, and the reason is in its own header: it writes the column to
//     the fold the log already holds, so a new entry would have nothing to say that the existing
//     entries do not.
//   - Cannot route yet, because the claim it writes under was read BEFORE the transaction opened:
//     `settlePendingRefund`'s two writes in `settle-pending-refund.ts` - the hand-off's
//     `refundedMinor: committedFigureMinor` and the cash arm's `refundedMinor: manualFigureMinor` -
//     the two returned descriptors in `orders.ts`, `resolveDeliveryDispute`'s `write` builder and
//     `cancelOrder`'s `refundRecord`, `closeLostChargeback` in
//     `controllers/order/reconciliation.ts`, and `providerRefundWrite` in
//     `reconciliation-refund-write.ts`. This writer's pin is on its own read inside the transaction,
//     which is a later instant, so it cannot reproduce that claim; on a row that moved in the window
//     it would write a figure priced from the stale read rather than match nothing.
//   - Cannot route yet, because the same call writes `refundStatus`: `settleManualRefund` in
//     `case-decision.ts`, the chargeback-without-payout release that sets `refundStatus: null` in
//     the same `data` as the figure. The refund-status census
//     (`scripts/check-refund-status-one-writer.js`) reads the `data` of orders writes, and a status
//     written through this writer is a statement it cannot see.
//   - Cannot route yet, because the same call writes the settled marker through `data`, which this
//     writer refuses by name (`data_names_the_marker`): `settleManualRefund`'s hand-payout settle in
//     `case-decision.ts`, where `refundStatus: "refunded"`, `...settledMarkerFor(...).data` and the
//     figure share one `data`; and `createOrder`'s allocation write in `orders.ts`, where
//     `...markerWrite.data` rides beside the figure. `settledMarkerFor` writes
//     `refundSettledMinor: { increment: input.amountMovedMinor }` (`order-refund-record.ts`), so the
//     marker moves by an amount of its own while the figure is set to another, and one statement
//     through this writer cannot state both.
//   - Excluded by name rather than by shape, and the one site in the census that silently does
//     nothing and returns success: `settleManualOrderRefund` in `orders.ts`, the fill-from-nothing.
//     Its where is `OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }]` and a miss
//     only skips the log entry below it, so its where is the whole of its safety and it cannot be
//     routed until its caller can tell a miss from a refusal.
//
// The class of safety this writer replaces: a claim about a clause is not a property of the figure.
// Each site's `where` carried a claim on the figure, and the scan that reads these writes cannot
// judge a value at all.
//
// What it refuses, and why two rules rather than a permission bit:
//
//   1. A figure below the money that actually moved (`refundSettledMinor`). No argument permits
//      that. It is the floor every lowering site in the tree already computes by hand, so the rule
//      states once what those call sites were each spelling out.
//   2. A figure below the row's current one, unless the caller states the floor it is lowering to
//      AND that floor is the settled marker this writer reads. A boolean "allow lower" would be
//      carried by every lowering write, and a site copying any of them would inherit it without
//      inheriting the reasoning. A floor has to match the row, so copying a sibling's line
//      is not enough: the copied number is checked against the row it lands on.
//
// A raise needs no argument, which is the common case: a site that only ever fills a figure from
// nothing is unchanged by this writer and cannot be refused by it.
//
// The price, said here rather than discovered in review: the writer reads the row inside the
// caller's transaction, so each write costs one indexed read on the money path. `updateMany` does
// not return the row, so there is no way to compare the figure without reading it, and the
// compare-and-set below is on the values that read returned - which is what turns a refusal into a
// lost update rather than a lost figure.
//
// The honest limit, the same one the row recorded: a runtime check only fires on a path that
// executes. A lowering write on a cold path is caught when that path runs, which is why the static
// scan keeps naming every write site rather than being replaced by this.

export type RefundedMinorRefusal =
  /** The order is not there: nothing was read, so nothing was judged. */
  | "order_missing"
  /** The figure asked for is below the money that actually moved. */
  | "below_money_that_moved"
  /** The figure asked for is below the row's own, and no floor was stated. */
  | "lowered_without_a_floor"
  /** A floor was stated, and it is not the settled marker this row holds. */
  | "floor_is_not_the_settled_marker"
  /** The caller's own claim names a figure this writer pins, so it can only fight it. */
  | "where_names_a_figure"
  /** The same call writes the settled marker through `data`, which can leave the row below rule 1. */
  | "data_names_the_marker"
  /** The figure asked for is not a number: `Number()` coerces it to NaN, which no rule can judge. */
  | "value_is_not_a_figure"
  /** The floor stated is not a number, so it cannot be the row's marker. */
  | "floor_is_not_a_figure"
  /** The figure the caller priced from is not a number, so it cannot be pinned. */
  | "claim_is_not_a_figure"
  /** The row moved between the read and the write: the claim no longer matches. */
  | "conflict";

export type RefundedMinorWriteResult =
  | {
      ok: true;
      previousMinor: number;
      writtenMinor: number | null;
      settledMinor: number;
      lowered: boolean;
    }
  | {
      ok: false;
      reason: RefundedMinorRefusal;
      previousMinor?: number;
      settledMinor?: number;
      requestedMinor?: number | null;
      statedFloorMinor?: number | null;
      /** The columns the caller's own where named, when it named one of the pinned figures. */
      namedFields?: string[];
    };

const whole = (value: number | null | undefined): number => Math.max(0, Math.round(Number(value ?? 0)));

/**
 * What the caller's own arithmetic was priced from.
 *
 * A site used to carry this as a `where` clause - `refundedMinor: reserved`, or
 * `sameNumberAsRead("refundedMinor", fresh?.refundedMinor)` - and this writer refused that clause
 * by name, because a second claim on a column the writer pins can only agree or fight. Moving the
 * claim in is the answer: it becomes a conjunct of the same `AND` the writer pins, so the write
 * lands only on a row that still carries what the caller priced from, and the site keeps the
 * protection it had instead of trading it for the writer's later read.
 *
 * It is required, and there is no second form: a site with no figure claim states `null`, which
 * pins the absent-field pair. The opt-out that used to sit beside it (`claimless: true`) was a way
 * to write the column claiming nothing at all, and a site that reads the figure and then lets the
 * writer pin only its own later read has lost the claim it was written under - the defect this
 * argument exists to prevent.
 */
export type RefundedMinorClaim = {
  expectMinor: number | null;
};

/**
 * Write the committed refund figure on one order, refusing the two ways it can go wrong.
 *
 * `where` and `data` are the caller's own: the claim the write runs under (ids, the status a
 * reservation sits in) and everything else the same call writes beside the figure. The figures
 * this writer read - and the one the caller read, through `expectMinor` - are pinned as conjuncts
 * of the same claim, so a row that moved between a read and the write makes the update match
 * nothing rather than overwrite.
 *
 * Rule 1 - nothing below the money that moved - holds on rows whose `refundedMinor` was at or above
 * `refundSettledMinor` when it was read. On a legacy row whose figure sits below its marker, an arm
 * can price a legitimate settlement below the marker and rule 1 refuses it: the marker floor is
 * this writer's, not something the caller's arm supplies.
 */
export const writeRefundedMinor = async (input: {
  tx: Prisma.TransactionClient;
  orderId: string;
  /** The caller's own claim on the row. Preserved verbatim; the writer adds to it, never edits it. */
  where?: Record<string, any>;
  /** Everything else this call writes beside the figure. */
  data?: Record<string, any>;
  /** The figure to write. `null` clears the column, which prices at zero. */
  value: number | null;
  /**
   * What this write is lowering to, for a lowering write only. Must be the row's
   * `refundSettledMinor`: the writer reads it and refuses a floor that disagrees, because a floor
   * that is not the row's own is a figure copied from somewhere the claim does not hold. Pass the
   * marker as `whole()` reads it - a row with no marker is `0`, not `null`.
   */
  atLeastMinor?: number | null;
} & RefundedMinorClaim): Promise<RefundedMinorWriteResult> => {
  const fresh = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    select: { refundedMinor: true, refundSettledMinor: true },
  });
  if (!fresh) return { ok: false, reason: "order_missing" };

  const previousMinor = whole(fresh?.refundedMinor);
  const settledMinor = whole(fresh?.refundSettledMinor);
  // Refused by name rather than judged by a comparison, because `Number({ increment: 1 })` and
  // `Number("abc")` are both NaN, every comparison against NaN is false, and a NaN figure written
  // through the guard is a cleared column dressed as a successful write.
  const requestedRaw = input.value === null ? null : Number(input.value);
  if (input.value !== null && !Number.isFinite(requestedRaw)) {
    return {
      ok: false,
      reason: "value_is_not_a_figure",
      previousMinor,
      settledMinor,
      requestedMinor: null,
    };
  }
  const requestedMinor = requestedRaw === null ? null : Math.round(requestedRaw);
  // A cleared column prices at zero, so a clear is judged as the write to zero it is.
  const wanted = requestedMinor === null ? 0 : requestedMinor;

  if (wanted < settledMinor) {
    return {
      ok: false,
      reason: "below_money_that_moved",
      previousMinor,
      settledMinor,
      requestedMinor,
    };
  }

  if (wanted < previousMinor) {
    if (input.atLeastMinor === null || input.atLeastMinor === undefined) {
      return {
        ok: false,
        reason: "lowered_without_a_floor",
        previousMinor,
        settledMinor,
        requestedMinor,
      };
    }
    if (!Number.isFinite(Number(input.atLeastMinor))) {
      return {
        ok: false,
        reason: "floor_is_not_a_figure",
        previousMinor,
        settledMinor,
        requestedMinor,
      };
    }
    if (Math.round(Number(input.atLeastMinor)) !== settledMinor) {
      return {
        ok: false,
        reason: "floor_is_not_the_settled_marker",
        previousMinor,
        settledMinor,
        requestedMinor,
        statedFloorMinor: Math.round(Number(input.atLeastMinor)),
      };
    }
  }

  // Rule 1 compares the figure with the marker the row held at the read, so a call that writes the
  // marker through `data` can leave the row below the money that moved without ever disagreeing with
  // what was read - the state rule 1 exists to prevent, written by the call meant to prevent it.
  //
  // Refused by name rather than by reading the value: a marker written as `{ increment }` or
  // `{ set }` is what this codebase already writes (`settledMarkerFor` in `order-refund-record.ts`
  // raises it with an increment), and any read of the value is a shape nobody thought of away from
  // being wrong. The
  // same rule as `where_names_a_figure`, applied to the other argument. A caller that genuinely
  // needs to move the marker does it in its own write.
  // The test is on the name, not on a comparison of the value: `Number({ increment: 40000 })` is
  // NaN and every comparison against NaN is false, so a value test accepts every operator shape -
  // and the operator shape is what this codebase already writes (`settledMarkerFor`, same file).
  // A name test cannot be talked around by a value. One shape is allowed through, because a routed
  // arm writes it: the marker set to the figure being written, which leaves the row exactly at rule
  // 1's floor rather than below it. Anything else that names the marker is refused.
  const data = (input.data ?? {}) as Record<string, any>;
  if ("refundSettledMinor" in data && data.refundSettledMinor !== null && data.refundSettledMinor !== undefined) {
    // The allowance is a plain finite number exactly equal to the figure, and nothing else. An
    // operator is refused even when it would happen to land equal - `{ set: figure }`,
    // `{ increment: 0 }` - because the value it lands is not knowable from the argument, and a
    // shape that has to be evaluated to be judged is where this class started.
    const written = data.refundSettledMinor;
    const allowed = typeof written === "number" && Number.isInteger(written) && written === wanted;
    if (!allowed) {
      return {
        ok: false,
        reason: "data_names_the_marker",
        previousMinor,
        settledMinor,
        requestedMinor,
      };
    }
  }

  // The claim this write runs under: the two figures it read, and the caller's own where.
  //
  // `AND` of conjuncts, not a spread into one object. `sameNumberAsRead` answers `{ OR: [...] }`
  // for an absent figure, so spreading two of them left a single `OR` key - the second pin - and on
  // a row holding neither figure the pin on `refundedMinor` vanished. That is the six absolute sets
  // that fill a figure from nothing, which is exactly where a concurrent write setting the figure
  // would have matched and been overwritten: the doc's "match nothing rather than overwrite" was
  // false there. `AND` also stops a caller's own clause from replacing a pin: a claim can narrow
  // this write, never replace the figures it was priced from. `refundRecordWhere` in
  // `order-refund-record.ts` is the same shape for the same reason.
  const claim: Record<string, any>[] = [
    sameNumberAsRead("refundedMinor", fresh?.refundedMinor ?? null),
    sameNumberAsRead("refundSettledMinor", fresh?.refundSettledMinor ?? null),
  ];
  // The caller's own figure claim, as a conjunct of the same `AND`. It is pinned the way the site
  // pinned it (`sameNumberAsRead`, so an absent figure is the unset-or-null clause rather than a
  // bare null that matches nothing on Mongo), and it is added before the caller's `where` so a
  // caller cannot reach the write with a claim on the figure it did not state.
  const expected = input.expectMinor ?? null;
  if (expected !== null && !Number.isFinite(Number(expected))) {
    return {
      ok: false,
      reason: "claim_is_not_a_figure",
      previousMinor,
      settledMinor,
      requestedMinor,
    };
  }
  claim.push(sameNumberAsRead("refundedMinor", expected));

  const callerWhere = input.where ?? {};
  if (Object.keys(callerWhere).length > 0) {
    // Refused rather than merged. The writer pins what it read, so a caller's second clause on the
    // same column can only agree, which is redundant, or disagree, which makes a write that can
    // never match and reads as a conflict nobody can clear. A caller with a claim on the figure
    // passes `expectMinor` instead, which the writer turns into a conjunct of the same claim.
    const nested = Array.isArray(callerWhere.AND) ? callerWhere.AND : [];
    const named = ["refundedMinor", "refundSettledMinor"].filter(
      (field) =>
        field in callerWhere ||
        nested.some((clause: any) => clause !== null && typeof clause === "object" && field in clause),
    );
    if (named.length > 0) {
      return {
        ok: false,
        reason: "where_names_a_figure",
        previousMinor,
        settledMinor,
        requestedMinor,
        namedFields: named,
      };
    }
    claim.push(callerWhere);
  }

  const written = await input.tx.orders.updateMany({
    where: { id: input.orderId, AND: claim },
    data: {
      ...(input.data ?? {}),
      refundedMinor: requestedMinor,
    },
  });
  if (written?.count !== 1) {
    return {
      ok: false,
      reason: "conflict",
      previousMinor,
      settledMinor,
      requestedMinor,
    };
  }

  return {
    ok: true,
    previousMinor,
    writtenMinor: requestedMinor,
    settledMinor,
    lowered: wanted < previousMinor,
  };
};

import { sameNumberAsRead } from "./order-refund-record";

// The one place an order's committed refund figure is written, and the two refusals that make it
// worth having.
//
// `orders.refundedMinor` is money COMMITTED to a refund: it rises when a decision or a payout
// reserves an amount, and it falls when a reservation comes back off. Eleven statements across five
// files write it today - five of them lowering arithmetic and six absolute sets - and each of the
// absolute sets is safe only because its own `where` carries a claim. That is the class of safety
// this writer replaces: a claim about a clause is not a property of the figure, and the scan that
// was meant to read these writes cannot judge a value at all.
//
// What it refuses, and why two rules rather than a permission bit:
//
//   1. A figure below the money that actually moved (`refundSettledMinor`). No argument permits
//      that. It is the floor every lowering site in the tree already computes by hand, so the rule
//      states once what five call sites were each spelling out.
//   2. A figure below the row's current one, unless the caller states the floor it is lowering to
//      AND that floor is the settled marker this writer reads. A boolean "allow lower" would be
//      carried by five of the eleven writes, and a sixth site copying any of them would inherit it
//      without inheriting the reasoning. A floor has to match the row, so copying a sibling's line
//      is not enough: the copied number is checked against the row it lands on.
//
// A raise needs no argument, which is the common case: the six absolute sets that only ever fill a
// figure from nothing are unchanged by this writer and cannot be refused by it.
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
    };

const whole = (value: number | null | undefined): number => Math.max(0, Math.round(Number(value ?? 0)));

/**
 * Write the committed refund figure on one order, refusing the two ways it can go wrong.
 *
 * `where` and `data` are the caller's own: the claim the write runs under (ids, the status a
 * reservation sits in, any marker it was priced from) and everything else the same call writes
 * beside the figure. The writer adds the two figures it read to the claim, so a row that moved
 * between its read and its write makes the update match nothing rather than overwrite.
 */
export const writeRefundedMinor = async (input: {
  tx: any;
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
   * that is not the row's own is a figure copied from somewhere the claim does not hold.
   */
  atLeastMinor?: number | null;
}): Promise<RefundedMinorWriteResult> => {
  const fresh = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    select: { refundedMinor: true, refundSettledMinor: true },
  });
  if (!fresh) return { ok: false, reason: "order_missing" };

  const previousMinor = whole(fresh?.refundedMinor);
  const settledMinor = whole(fresh?.refundSettledMinor);
  const requestedMinor = input.value === null ? null : Math.round(Number(input.value));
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

  const written = await input.tx.orders.updateMany({
    where: {
      id: input.orderId,
      ...sameNumberAsRead("refundedMinor", fresh?.refundedMinor ?? null),
      ...sameNumberAsRead("refundSettledMinor", fresh?.refundSettledMinor ?? null),
      ...(input.where ?? {}),
    },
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

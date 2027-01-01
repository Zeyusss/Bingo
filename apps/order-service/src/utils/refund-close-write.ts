// What a close writes on the order's refund status, in one place.
//
// Eight statements in six files end with an order by nulling `refundStatus`, and one of them can be
// handed a row whose `refundedMinor` records a refund that really happened - the shape row 4,439
// measured: a manual-status row whose refund the provider never wrote back, closed as a loss.
// Nulling the status there is what erased the refund, because `netRevenueOf`
// (packages/utils/order-status.ts) subtracts the figure only when the status says "refunded", or
// when the settled marker is set: the seller was credited 450.00 on an order whose buyer had 420.00
// back.
//
// So the rule lives here: a close that finds a real figure keeps the refund priced, records the
// settled figure when nothing has, and says on the row that the provider reported none. A row with
// no figure gets the plain clear it has always had. The guard is on the figure, never on the path,
// which is the whole point of putting it here - the close that appears next year gets the rule by
// calling this rather than by someone remembering the paragraph above.
//
// The values come from here; the spelling stays at the call site. Both refund censuses read the
// statement: `check-refund-status-one-writer` does not follow a status spread from a patch builder
// (it says so in its own header), and `count-guard-check` reads a call as an argument as an
// unreadable write. A site that spread this object into `data` would therefore put the status
// outside every guard that watches the column, on the one row that exists because the column was
// written wrongly. `refundStatusPromotion` in order-refund-record.ts is spelled the same way for
// the same reason: the rule in one place, the literal where the guards can see it.

export type RefundCloseInput = {
  /** The refund the row itself records, in minor units. Above zero means the money went back. */
  refundedMinor?: number | null;
  /** What the row already says has settled. Used when the figure is real and this is empty. */
  refundSettledMinor?: number | null;
  /** The instant to stamp, so a caller's own clock and its write agree. */
  now?: Date;
  /**
   * Whether this close was told by the payment provider that nothing was refunded. True on the
   * closes that ask the provider (the reconciliation clear, the lost-chargeback close, the cancel
   * loss arm); false on a close that recorded the refund itself, where stamping the marker would
   * say the provider disagreed about a refund nobody asked it about.
   */
  providerSaidNone?: boolean;
};

export type RefundCloseWrite = {
  /** True when the row's own figure records money that went back, so the close must not erase it. */
  keepsStatus: boolean;
  /** The settled figure to write on that arm: the marker when it is set, else the figure. */
  settledMinor: number;
  /** Set only when the provider answered none on a row whose own figure says otherwise. */
  saidNoneAt: Date | null;
};

/**
 * The refund status a close writes, decided from the figure the close leaves on the row.
 *
 * With a figure above zero the close keeps the refund: the status becomes "refunded", the settled
 * figure is filled from the column when the marker is empty (so the second pricing arm sees it
 * too), and `refundProviderSaidNoneAt` records that the provider reported no refund while the row's
 * own record says there was one. The owed and base columns are the caller's, cleared as every close
 * clears them.
 *
 * With no figure the close writes the plain clear the six closes have always written - the guard is
 * on the figure, never on the path, so a row that records nothing keeps today's behaviour exactly.
 *
 * "Refunded" rather than the status the row already held: a row left at `manual` or `manual_pending`
 * would stay in the refund queue asking a person to send money the row's own figure says already
 * went back, and the queue's sentence is the one a person acts on. The marker beside it is what
 * tells the reader the provider disagrees, which is the fact the log used to hold alone.
 */
export const refundCloseWrite = (input: RefundCloseInput = {}): RefundCloseWrite => {
  const figure = Math.max(0, Math.round(Number(input.refundedMinor ?? 0)));
  if (figure <= 0) {
    return { keepsStatus: false, settledMinor: 0, saidNoneAt: null };
  }
  const settled = Math.max(0, Math.round(Number(input.refundSettledMinor ?? 0)));
  return {
    keepsStatus: true,
    // The figure the row already records is the money that moved; the settled column is filled
    // from it only when nothing has recorded a settled amount, so a larger, later figure is not
    // overwritten downwards.
    settledMinor: settled > 0 ? settled : figure,
    saidNoneAt: input.providerSaidNone ? input.now ?? new Date() : null,
  };
};

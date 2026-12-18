// What the total line is called, decided once.
//
// The question the label answers is "was this order ever paid?", not "is it still paid?". A fully
// refunded order was paid, and calling its total "Order total:" tells an operator it never was - the
// seller page learned that and recorded it where its summary block is built, and this module is that
// rule moved to where both consoles can read it instead of each restating it.
//
// The rule, in one line: a refund is proof the order took money, so any refund fact reads
// "Total Paid:" whatever the status column says now; the arm with no such proof is the only one that
// has to ask, and it asks the order's status after the money that came back is taken off.
//
// Admin and seller both print `order.total`, the gross, on every surface. Only the word was ever
// wrong, which is why this is one function over the row rather than a second figure.

export type OrderTotalLabel = "Total Paid:" | "Order total:";

/**
 * The refund facts a row can carry, from whichever surface is asking.
 *
 * `refundCaseStatus` is the case's own state, which the admin payload sends beside the order's: a
 * decision writes no order refund status, so a card that read only the order's columns would call a
 * refunded order "Order total:" while the case row underneath it read "Refund issued".
 */
export type OrderTotalLabelRow = {
  status?: string | null;
  total?: number | null;
  refundStatus?: string | null;
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundOwedMinor?: number | null;
  // `Date | string`: the seller summary's row carries these as the driver hands them back, and this
  // rule only ever asks whether they are set. A narrower type here describes the shape one caller
  // happens to have rather than the shape the rule reads.
  refundUnattributedAt?: Date | string | null;
  chargebackLostAt?: Date | string | null;
  refundCaseStatus?: string | null;
};

/** Whether anything on this row says a refund happened or was asked for. */
export const refundIsOnRecord = (row: OrderTotalLabelRow): boolean =>
  Boolean(row.refundStatus) ||
  Boolean(row.refundUnattributedAt) ||
  Boolean(row.chargebackLostAt) ||
  // "none" is the literal case-decision.ts writes on every decision that refunded nothing, so it
  // is a decision about a refund rather than a refund.
  (Boolean(row.refundCaseStatus) && row.refundCaseStatus !== "none") ||
  Number(row.refundedMinor ?? 0) > 0 ||
  Number(row.refundSettledMinor ?? 0) > 0 ||
  Number(row.refundOwedMinor ?? 0) > 0;

export const orderTotalLabel = (
  row: OrderTotalLabelRow,
  /**
   * Whether the money arrived, from whichever source the caller trusts.
   *
   * Required rather than derived here, because the two consoles answer it from different places: the
   * admin payload carries the status column, and the seller page passes the fold's answer for a row
   * with a history. What is shared is the rule about what a refund fact does to the label, not the
   * source of "was it paid" - the seller summary's own docblock makes that distinction and this
   * function has to keep it or it would silently overrule the fold.
   */
  paid: boolean,
): OrderTotalLabel => {
  // A refund is proof the order took money, so any refund fact reads "Total Paid:" whatever the
  // status column says now - and whatever the caller passed for `paid`.
  if (refundIsOnRecord(row)) return "Total Paid:";
  return paid ? "Total Paid:" : "Order total:";
};

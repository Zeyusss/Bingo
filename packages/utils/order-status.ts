// The status words an order can actually hold.
//
// Both order lists in the product (the admin one and the seller one) read this,
// because their filters had drifted from the data they filter: the admin list
// shows every order with isDeleted:false, which includes the two words a
// checkout writes before money arrives, while its filter accepted only Pending,
// Paid and Cancelled and refused anything else. A row an operator can see but
// cannot select, or hide, is a filter that lies about the list.
//
// pending_payment  a checkout session created the order; no money yet
// Pending          placed and awaiting cash on delivery at the door
// Paid             the card payment settled (the webhook completes the order)
// Cancelled        cancelled by the buyer, the seller, an operator or the sweep
// abandoned        the checkout was given up on and the hold released; the
//                  lifecycle job soft-deletes these, so they only appear while
//                  that sweep has not run yet
export const ORDER_STATUSES = [
  "pending_payment",
  "Pending",
  "Paid",
  "Cancelled",
  "abandoned",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const isOrderStatus = (value: unknown): value is OrderStatus =>
  typeof value === "string" && (ORDER_STATUSES as readonly string[]).includes(value);

// An order that counts as a sale: the card payment settled. One status, not a
// list, because `Paid` is the only word money arrives under. `Pending` is cash
// on delivery that has not been collected at the door yet, and `pending_payment`
// and `abandoned` are checkouts with nothing behind them.
//
// Refunded orders keep `Paid`, because there is no refunded state in this file,
// so any figure filtered by this still includes money that was given back. That
// question is open; this constant does not answer it.
export const SALE_ORDER_STATUS = "Paid";

// The `where` fragment for it. Spread it into a where, or use it on a relation:
// `prisma.order_items.findMany({ where: { order: saleOrderWhere() } })`.
//
// Soft-deleted rows are out by default: an order removed from the record should
// not read as a sale in the dashboards that hide it. A figure that has to keep
// counting them - the money was taken, and a support number that shrinks when
// someone soft-deletes an order is worse than one that includes it - passes
// { includeDeleted: true }, so the exception is visible at the call site instead
// of living in a second spelling of this predicate.
export const saleOrderWhere = ({
  includeDeleted = false,
}: { includeDeleted?: boolean } = {}) => ({
  status: SALE_ORDER_STATUS,
  ...(includeDeleted ? {} : { isDeleted: false }),
});

/** The same question asked of a row already in memory, not of the database. */
export const countsAsSale = (order: {
  status?: string | null;
  isDeleted?: boolean | null;
}): boolean => order.status === SALE_ORDER_STATUS && order.isDeleted !== true;

// The money figures use this, not saleOrderWhere, so "which orders count" and
// "what a counted order is worth" can change independently. Today they are the
// same filter: an order that took money is an order that took money. They are
// two names because the next question - a disputed charge, a refund that has
// not settled - is a money question and must not move a count.
export const netSaleOrderWhere = ({
  includeDeleted = false,
}: { includeDeleted?: boolean } = {}) => saleOrderWhere({ includeDeleted });

/** The columns a money figure needs, in one place so no caller forgets one. */
export const NET_MONEY_SELECT = {
  total: true,
  refundedMinor: true,
  refundStatus: true,
} as const;

/**
 * What an order kept, in EGP.
 *
 * Refunds never move an order off `Paid` - order-status.ts says so above - so
 * every sum over Paid carried money that had been handed back. The refunded
 * amount is `refundedMinor`, in minor units; `total` is EGP, so the conversion
 * lives here and nowhere else.
 *
 * Rows written before `refundedMinor` existed carry the status and not the
 * amount. A row whose status is "refunded" with no amount was a full refund, so
 * it nets to zero; "pending", "manual" and "manual_pending" with no amount has
 * nothing confirmed back, so it keeps its full value. That rule is what lets
 * this reach old data instead of only new.
 */
export const netRevenueOf = (order: {
  total?: number | null;
  refundedMinor?: number | null;
  refundStatus?: string | null;
}): number => {
  const total = Number(order.total ?? 0);
  const recorded = order.refundedMinor;
  if ((recorded === null || recorded === undefined) && order.refundStatus === "refunded") {
    return 0;
  }
  return total - Number(recorded ?? 0) / 100;
};

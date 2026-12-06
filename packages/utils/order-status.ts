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

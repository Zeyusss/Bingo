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

// The sentence every reconciliation stamp carries unless a caller says something
// more specific.
//
// It lives in the shared package because two places have to agree on it: the
// payment path that writes the stamp, and the queue screen, which shows a row's
// own reason only when it is not this one. Two copies of the string is how the
// screen starts printing the default on every row again, which is what it looked
// like before: eighteen of twenty rows with the same sentence under a column
// heading that promised something specific.
export const DEFAULT_RECONCILIATION_REASON =
  "Payment captured for an order whose stock is no longer held. The order was not completed and nothing automatic will touch it.";

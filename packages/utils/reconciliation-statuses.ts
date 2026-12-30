// The statuses an order can carry a reconciliation stamp in.
//
// The webhook stamps an order it could not complete and keeps the status it read
// the order in; the admin clear action completes from exactly those statuses.
// While the two lists were separate literals nothing tied them together, so a
// third status in the writer would have left the clearer refusing every order
// stamped in it: the stamp visible, the button offered, and the only answer
// "no longer waiting to be completed". One list, imported by both sides.
//
// It lives in packages/utils rather than beside the clearer because a third reader appeared: the
// queue screen has to know whether the clear action will take a row before it offers a control that
// presses it. A screen that cannot read this list can only guess, and the first version of that
// control was offered on a cancelled order - the one shape the claim answers 409 for.
//
// A stamped order is one that was read as abandoned or as still waiting for its
// payment, and either is the clear action's to complete.
export const STAMPED_ORDER_STATUSES = ["pending_payment", "abandoned"] as const;

/** The same list as a mutable array, for a Prisma `in` and a status literal. */
export const stampedOrderStatuses = (): string[] => [...STAMPED_ORDER_STATUSES];

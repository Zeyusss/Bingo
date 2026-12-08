// The short order id a seller sees, in one place.
//
// Row 514. The orders list and the payments list printed the last six
// characters of an order id in upper case, and the order page those rows link to
// printed the same six characters in lower case, so the same order read as two
// different ids depending on which screen a seller was looking at.
//
// This only makes the three screens agree. Whether six characters of an id is
// the right thing to show at all is the owner's decision and is not changed
// here: six hex characters collide once a seller has thousands of orders, and
// the fix for that is a display id of its own, not a case change.
export const shortOrderId = (id: string): string => id.slice(-6).toUpperCase();

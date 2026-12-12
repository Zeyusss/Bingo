// The order reference a seller sees, in one place.
//
// Row 514. The orders list and the payments list printed the last six
// characters of an order id in upper case, and the order page those rows link to
// printed the same six characters in lower case, so the same order read as two
// different ids depending on which screen a seller was looking at.
//
// That is fixed by having one helper, and the helper now answers with the order's own
// short number (ORD-1042) when the row carries one - the label the buyer sees and support
// searches by - falling back to the six characters for a row written before the numbers
// existed. The decision itself lives in packages/utils/order-number.ts, shared with the
// buyer's and the admin's screens: three apps naming one order three ways is exactly the
// defect row 514 found, and a per-app copy of the rule is how it comes back.
import { orderReferenceOf } from "@packages/utils/order-number";

export const shortOrderId = (order: {
  id?: string | null;
  orderNumber?: string | null;
}): string => orderReferenceOf(order);

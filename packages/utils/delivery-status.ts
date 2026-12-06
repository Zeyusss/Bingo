// The delivery words an order can actually hold, in the order they happen.
//
// This list is the one place both the API and the screens read it from, because
// they drifted: the seller order filter offered "Processing", which no order has
// ever held, and dropped "Ordered" and "Cancelled" without a word, so choosing
// one of them returned the unfiltered list. A status a screen offers and a
// status the API accepts have to be the same set.
//
// Ordered    every order starts here (payment.ts writes it at completion)
// Packed     the seller has packed it
// Shipped    handed to the carrier
// Out for Delivery  with the courier
// Delivered  received, or auto-confirmed after the cash-on-delivery window
// Cancelled  the delivery will not happen; the cancel paths write it
//
// An order created before this field existed reads as absent, which every
// consumer already treats as "Ordered".
export const DELIVERY_STATUSES = [
  "Ordered",
  "Packed",
  "Shipped",
  "Out for Delivery",
  "Delivered",
  "Cancelled",
] as const;

export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const isDeliveryStatus = (value: unknown): value is DeliveryStatus =>
  typeof value === "string" && (DELIVERY_STATUSES as readonly string[]).includes(value);

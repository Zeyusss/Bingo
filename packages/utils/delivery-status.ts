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

// Where the platform draws the line for a cancellation, kept here rather than in the route that first
// needed it.
//
// The cancel route has refused an order past this point since it was written, with the array inline
// in its handler: once an order is packed the goods are moving, and a refund from there is a return,
// and returns are not built. The expiry decision (row 1139) cancels orders too, and it must not be
// looser than the route a person would otherwise use - a decide route that cancels what the cancel
// route refuses is two answers to one fact, which is the defect class this list exists to prevent.
//
// Absent means "Ordered": the header above says every consumer reads it that way, and
// order-list-filters.ts and lifecycle-alert-filters.ts both do. So an order written before the
// column existed is cancellable, and so is one already cancelled - cancelling a cancelled order is
// not a second cancellation.
export const NON_CANCELLABLE_DELIVERY_STATUSES = ["Packed", "Shipped", "Out for Delivery", "Delivered"] as const;

export const isCancellableDeliveryStatus = (deliveryStatus?: string | null): boolean =>
  !deliveryStatus || !(NON_CANCELLABLE_DELIVERY_STATUSES as readonly string[]).includes(deliveryStatus);

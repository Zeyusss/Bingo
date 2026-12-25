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
// Cancelled  legacy, and no writer sets it any more: the cancel paths write `status: "Cancelled"`
//            and leave this column at the parcel's last real step, because the ending is the
//            log's own fact (`wasCancelled`). It stays for rows written before that change.
//            Every writer that ever set it set `status: "Cancelled"` in the same write
//            (d0f2cc787, 50baccdec, 890c19d01), and the writer that removed it did so on rows
//            already carrying that status (0d29251be). But such a row can still hold it beside a
//            live status: `cancellation_reverted` puts the row's own delivery value back
//            (orders.ts:9992), and a dispute resolved as delivered writes `status: "Paid"` and
//            touches this column not at all (orders.ts:6360) - either moves the status and
//            leaves the member behind. So it is a display arm and must not be deleted: deleting
//            it turns those rows into `{ kind: "unrecognised" }` and prints "Status not
//            recognised" on a buyer's page. The receipt confirmation's refusal of a cancelled
//            row is one route's reason, not the reason that shape is impossible.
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

/**
 * The same rule for an operator's cancellation, which may stop an order that is packed but has
 * not shipped. Packed is the last step whose units are still in the seller's hands, so stopping
 * one is a cancellation rather than a return: nothing has left, and the stock goes back through
 * the same claim the buyer's cancel uses. Shipped and beyond stay refused on this door too -
 * once the parcel is with a carrier the honest door is a return, and returns are not built.
 *
 * It lives here, beside the buyer's rule, for the reason that comment above gives: the expiry
 * decision cancels orders as well, and a second copy of the boundary is how one route ends up
 * cancelling what another refuses.
 */
export const isCancellableDeliveryStatusByOperator = (deliveryStatus?: string | null): boolean =>
  isCancellableDeliveryStatus(deliveryStatus) || deliveryStatus === "Packed";

// The five steps a delivery walks through, in the order they happen. Cancelled
// is a member of DeliveryStatus but not a step, which is exactly why the seller
// page's stepper used to render nothing for it: the page held this list by hand
// and asked indexOf, so every status outside it answered -1 and drew five grey
// circles with nothing marked (row 892).
export const DELIVERY_STEPS = [
  "Ordered",
  "Packed",
  "Shipped",
  "Out for Delivery",
  "Delivered",
] as const;

export type DeliveryStep = (typeof DELIVERY_STEPS)[number];

// What a stored status means to a screen. Three answers, and every member of
// DeliveryStatus has one, because this is a Record rather than a search: a
// status added to the vocabulary later fails to compile until it is answered
// here, instead of falling through to a blank or a -1 at render time.
export type DeliveryProgress =
  | { kind: "step"; index: number; label: DeliveryStep }
  | { kind: "cancelled" }
  | { kind: "unrecognised" };

export const DELIVERY_PROGRESS: Record<DeliveryStatus, DeliveryProgress> = {
  Ordered: { kind: "step", index: 0, label: "Ordered" },
  Packed: { kind: "step", index: 1, label: "Packed" },
  Shipped: { kind: "step", index: 2, label: "Shipped" },
  "Out for Delivery": { kind: "step", index: 3, label: "Out for Delivery" },
  Delivered: { kind: "step", index: 4, label: "Delivered" },
  Cancelled: { kind: "cancelled" },
};

// The status a row means when it carries none. Named so the three readers below
// say the same thing about the same row instead of each writing "Ordered", and
// so one of them cannot invent "Processing", which no order has ever held
// (row 893).
export const deliveryStatusOrOrdered = (status?: string | null): DeliveryStatus =>
  isDeliveryStatus(status) ? status : "Ordered";

// Absent reads as "Ordered", which is what the header above says every consumer
// already does for a row written before the column existed. A string that is not
// in the vocabulary answers "unrecognised" rather than being folded into a step:
// a screen that shows "Ordered" for a status nobody has written is the same
// defect as the -1, one step quieter.
export const deliveryProgressOf = (status?: string | null): DeliveryProgress => {
  if (status && !isDeliveryStatus(status)) return { kind: "unrecognised" };
  return DELIVERY_PROGRESS[deliveryStatusOrOrdered(status)];
};

// The words a buyer reads for a status. Total over the vocabulary, with an
// honest answer for a value that is not in it.
export const deliveryLabelOf = (status?: string | null): string => {
  if (status && !isDeliveryStatus(status)) return "Status not recognised";
  return deliveryStatusOrOrdered(status);
};

// The badge classes for the same statuses, beside the words so the colour and
// the word cannot be chosen from two different opinions. Packed and Out for
// Delivery used to fall to the default grey: the buyer's card had no arm for
// either, so an order on its way looked like an order nobody had touched.
export const DELIVERY_CLASS: Record<DeliveryStatus, string> = {
  Ordered: "bg-gray-100 text-gray-800 border-gray-200",
  Packed: "bg-indigo-100 text-indigo-800 border-indigo-200",
  Shipped: "bg-blue-100 text-blue-800 border-blue-200",
  "Out for Delivery": "bg-orange-100 text-orange-800 border-orange-200",
  Delivered: "bg-green-100 text-green-800 border-green-200",
  Cancelled: "bg-red-100 text-red-800 border-red-200",
};

export const deliveryClassOf = (status?: string | null): string =>
  DELIVERY_CLASS[deliveryStatusOrOrdered(status)];

// Whether an order still has a delivery ahead of it. The buyer's profile card
// counted "Processing" as everything that was not Delivered and not null, so a
// cancelled order sat inside a word the server never wrote, while a row with no
// status was left out of the count entirely. Under the name "In progress" the
// count is this, and nothing else.
export const isDeliveryInProgress = (status?: string | null): boolean => {
  const answered = deliveryStatusOrOrdered(status);
  return answered !== "Delivered" && answered !== "Cancelled";
};

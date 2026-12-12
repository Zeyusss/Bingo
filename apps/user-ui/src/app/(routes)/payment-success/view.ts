// What the payment-success page shows, and why. Kept out of the component so
// the rule can be tested: the page used to believe the URL, and a crafted or
// stale /payment-success?redirect_status=succeeded link showed a success screen
// (and emptied the cart) with no payment behind it.
//
// The other direction held for longer: ?redirect_status=failed told the buyer
// "You have not been charged for this attempt" without asking the server
// anything, so a payment that had landed could be announced as a failed one, and
// a stale tab could repeat it. Stripe puts redirect_status on the return URL, but
// it describes the step the buyer just finished, and it is a string anyone can
// type: a card decline redirects with "failed", and so does a hand-written link.
//
// ?method=cod was the same mistake in a quieter place: it chose whether a Pending
// order counted as placed, so a cash buyer who arrived without it was shown the
// "we could not confirm" alarm for an order that had been placed. The order row
// carries its own paymentMethod, so nothing here reads a query string at all.
// decideView answers for every visit, from the rows the server returns.

import { isCashOnDelivery } from "@packages/utils/payment-method";

// `unconfirmed` is a read that succeeded and found no placed order: the page knows
// something. `unknown` is the window ending with no usable answer to the latest
// look - a refusal, a 500, a dropped connection - which says nothing about the
// payment, so it must not borrow the sentence that sounds like a verdict on it.
// The latest look, not the window: an earlier successful read does not make the
// lost answer any less lost, and the copy must not claim the page never read.
export type View = 'checking' | 'success' | 'processing' | 'unconfirmed' | 'unknown';

// A card payment is real only when the order reached Paid. Pending is not a
// card state: a card order waits as pending_payment until the webhook confirms it.
export const CARD_PAID = new Set(['Paid']);

// Cash on delivery: the placed order is the proof. Pending is the COD placed
// state; Paid is a COD order the buyer has since settled at the door.
export const COD_PLACED = new Set(['Pending', 'Paid']);

/**
 * The view for this session's orders (already filtered to the sessionId), each
 * judged by its own payment method. `processing` means "not settled yet, look
 * again"; nothing here trusts a query string, so a direct visit to the page gets
 * the same answer as a real return.
 */
export const decideView = (
  orders: Array<{ status?: string | null; paymentMethod?: string | null }>,
): View => {
  // No row for this session yet. Nothing here means nothing was placed, and with
  // no row there is no payment method to reason from either, so keep looking.
  if (orders.length === 0) return 'processing';
  const placed = (order: { status?: string | null; paymentMethod?: string | null }) =>
    isCashOnDelivery(order.paymentMethod)
      ? COD_PLACED.has(order.status ?? '')
      : CARD_PAID.has(order.status ?? '');
  if (orders.some(placed)) return 'success';
  if (orders.some((order) => order.status === 'Cancelled')) return 'unconfirmed';
  // pending_payment: the card step has not been confirmed by the webhook yet.
  if (orders.some((order) => order.status === 'pending_payment')) return 'processing';
  return 'unconfirmed';
};

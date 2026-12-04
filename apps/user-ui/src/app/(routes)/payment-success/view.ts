// What the payment-success page shows, and why. Kept out of the component so
// the rule can be tested: the page used to believe the URL, and a crafted or
// stale /payment-success?redirect_status=succeeded link showed a success screen
// (and emptied the cart) with no payment behind it.
//
// Stripe puts redirect_status on the return URL. "succeeded" only means the 3D
// Secure step finished, so it starts a lookup, it does not end one. The server's
// order is the only thing that can say a payment happened.

export type View = 'checking' | 'success' | 'processing' | 'failed' | 'unconfirmed';

// A card payment is real only when the order reached Paid. Pending is not a
// card state (a card order waits as pending_payment until the webhook confirms
// it), and Pending on a cash order means the buyer has not paid yet either.
export const CARD_PAID = new Set(['Paid']);

// Cash on delivery: the placed order is the proof. Pending is the COD placed
// state; Paid is a COD order the buyer has since settled at the door.
export const COD_PLACED = new Set(['Pending', 'Paid']);

export const viewFromParams = (redirectStatus: string | null): View => {
  if (redirectStatus === 'failed' || redirectStatus === 'requires_payment_method') return 'failed';
  // Everything else, including redirect_status=succeeded, is checked against the
  // server before the page calls it a success.
  return 'checking';
};

/**
 * The view for this session's orders (already filtered to the sessionId).
 * `processing` means "not settled yet, look again"; nothing here trusts a query
 * string, so a direct visit to the page gets the same answer as a real return.
 */
export const decideView = (
  orders: Array<{ status?: string | null }>,
  isCod: boolean,
): View => {
  if (orders.length === 0) {
    // A card return can beat the order write; keep looking. Cash on delivery
    // creates its orders before redirecting, so nothing here means nothing was placed.
    return isCod ? 'unconfirmed' : 'processing';
  }
  const placed = isCod ? COD_PLACED : CARD_PAID;
  if (orders.some((order) => placed.has(order.status ?? ''))) return 'success';
  if (orders.some((order) => order.status === 'Cancelled')) return 'unconfirmed';
  // pending_payment: the card step has not been confirmed by the webhook yet.
  if (orders.some((order) => order.status === 'pending_payment')) return 'processing';
  return 'unconfirmed';
};

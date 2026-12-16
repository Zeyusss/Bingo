/**
 * The identity a settled-refund write records against `orders.refundSettledIds` when it holds no
 * provider refund id.
 *
 * The marker counts money; the list beside it says which money. Until this module the list was
 * partial - the provider's refund ids when a caller had them, and nothing at all when it did not -
 * so a reader could not treat it as the account of what the marker counted. A writer that holds the
 * provider's ids records them as themselves, one entry per id, because the failure arm pulls the id
 * it names back off the marker and a combined key would leave that refund's money counted as settled
 * for ever. A writer that holds none records one of the two derived identities instead:
 *
 *  - the charge's cumulative refunded figure, which is the provider's own statement of what it
 *    returned on that payment - the same figure `refundedMinor` is written from, so the identity
 *    and the figure come from one read;
 *  - otherwise the order and the figure it settled, because an order's marker can be raised for a
 *    given figure once.
 *
 * The derived keys cannot collapse to a shared value: `amount_refunded` is written as
 * `Number(charge.amount_refunded ?? 0)`, so the cumulative is always a number, and the sweep's form
 * carries the order id.
 *
 * What this does not do: two movements that land the same identity are refused, so a refund that
 * fails and is replaced at the same cumulative, or a second sweep raising the same figure on one
 * order, counts once. That is rare, loud and traceable, and it is the shape already filed against
 * the attribution's payment-grained key.
 */
export const settledRefundIdentity = (input: {
  /** The payment the money moved on, for the charge-grained fallback. */
  paymentIntentId?: string | null;
  /** The charge's cumulative refunded figure in minor units, for the charge-grained fallback. */
  amountRefundedMinor?: number | null;
  /** The order, for the order-grained fallback. */
  orderId?: string | null;
  /** The figure this movement settles, for the order-grained fallback. */
  settledMinor?: number | null;
}): string | null => {
  if (input.paymentIntentId && input.amountRefundedMinor !== null && input.amountRefundedMinor !== undefined) {
    return `charge:${input.paymentIntentId}:${Math.round(Number(input.amountRefundedMinor))}`;
  }

  if (input.orderId && input.settledMinor !== null && input.settledMinor !== undefined) {
    return `order:${input.orderId}:${Math.round(Number(input.settledMinor))}`;
  }

  return null;
};

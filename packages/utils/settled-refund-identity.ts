/**
 * The identity a settled-refund write records against `orders.refundSettledIds` when it holds no
 * provider refund id.
 *
 * The marker counts money; the list beside it says which money. A writer that holds the provider's
 * ids records them as themselves, one entry per id, because the failure arm pulls the id it names
 * back off the marker. A writer that holds none records a derived identity instead: the payment and
 * the figure the marker stands at once the write lands, or the order and that figure where the
 * caller has no payment.
 *
 * Why the marker's figure rather than the provider's cumulative, which this module used to name:
 * the failure arm has to be able to work out, from the order row alone, which entry a failing refund
 * belongs to. The marker is on the row; the charge's cumulative at the moment of the raise is not -
 * the charge's own figure has moved on by the time a refund fails, and the row never held it. An
 * entry keyed on a figure nobody can recompute is an entry nothing can ever release, which is the
 * fault this grain closes.
 *
 * The figure is also what makes the key unique per order: the marker only rises, except where a
 * failure lowers it, and a lowering removes the entry it released - so the next movement to land
 * that same figure records the key again rather than being read as a duplicate of a movement that
 * has been undone.
 *
 * What this does not do: two movements that land the same identity are refused, so a raise whose
 * marker figure the row already counts counts once. That is rare, loud and traceable, and it is the
 * shape already filed against the attribution's payment-grained key.
 */
export const settledRefundIdentity = (input: {
  /** The payment the money moved on, when the caller holds it. */
  paymentIntentId?: string | null;
  /** The order, for a caller with no payment on the row. */
  orderId?: string | null;
  /** The figure the marker holds once the write lands - `settledMarkerFor(...).settledMinor`. */
  settledMinor?: number | null;
}): string | null => {
  if (input.settledMinor === null || input.settledMinor === undefined) return null;
  const figure = Math.round(Number(input.settledMinor));
  if (input.paymentIntentId) return `charge:${input.paymentIntentId}:${figure}`;
  if (input.orderId) return `order:${input.orderId}:${figure}`;
  return null;
};

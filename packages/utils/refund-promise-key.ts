/**
 * The idempotency key for one refund PROMISE, built from the same two figures the order log's
 * `refund_committed` discriminator uses (`pending-request:<owed>:<settled>`,
 * settle-pending-refund.ts:849): what the row still owed, and how much had already settled when the
 * promise was made.
 *
 * The order is in the key because the provider's idempotency window is global, not per order: a key
 * built from the figures alone makes two orders that each refund the same amount with the same
 * settled figure the same request, and the provider refuses the second as a reused key with a
 * different payment_intent. The order id is what keeps two orders disjoint.
 *
 * Two sends of one promise - the sweep's backoff, a retry after a lost answer - carry the same key,
 * so the provider answers with the one refund it holds. A second promise on the same order carries a
 * different pair, so it is a different request instead of a replay of the first. A key naming only
 * the order could not tell those apart: the provider returned the first refund for the second
 * promise, the caller read success carrying the old refund's id, and the new amount never left.
 *
 * One notion of "which promise", not two: the event side and the provider side read the same inputs.
 * Kept in a package rather than beside the send so a caller can build the key without loading the
 * Stripe client, and so a spec that doubles the send module still gets the real key.
 */
export const refundPromiseKey = (
  orderId: string,
  owedMinor: number,
  settledMinor: number | null | undefined,
): string =>
  `pending-request:${orderId}:${Math.max(0, Math.round(Number(owedMinor ?? 0)))}:${Math.max(
    0,
    Math.round(Number(settledMinor ?? 0)),
  )}`;

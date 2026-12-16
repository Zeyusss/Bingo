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
 * Every segment is a fact the SEND carries, not a fact the row carries: the order, the payment, the
 * figure this send moves, and the settled figure the promise was priced against. The first version of
 * this key named the row's cap while the body sent the cap less what had settled, so on a capped row
 * with money already settled the key described an amount the send did not move; and the fallback
 * named the order's total for the callers that send no amount at all. A segment that describes a
 * figure the send does not carry is a segment that lies about the request.
 *
 * One notion of "which promise", not two: the event side and the provider side read the same inputs. *
 * The payment intent IS in the key, because an intent swap means a different payment is being
 * refunded, and two sends of two payments are two promises - a different key there is the key doing
 * its job, not a hazard. The hazard it could create is a retry of ONE promise carrying two keys,
 * which needs the row's promise to be replaced while the first send is unresolved: that is the
 * replaced-session claim's defect (todo-01M9ZVEC1F4ZXKJMDGF2V1789P, orders.ts:1358-1375), and it is
 * why that row must be fixed rather than why the intent stays out. The clause that makes it concrete:
 * in that arm the row's intent and the send's intent are two different values for the same fact - the
 * send uses the event's paymentIntent.id and the row carries it only after the claim - so the intent
 * is not one fact until that claim refuses a row that already carries a refund.
 *
 * Leaving it out was the alternative and it is worse: the four callers that pass no key fall back to
 * the order's total, so every send on one order builds one key - the per-order key this module exists
 * to replace, one field longer - and the replaced-session arm and a later cancellation would collide
 * on it with different payment_intents, which the provider refuses.
 */
export type RefundPromiseAmount = number | "whole-intent";

export const refundPromiseKey = (
  orderId: string,
  paymentIntentId: string | null | undefined,
  amount: RefundPromiseAmount,
  settledMinor: number | null | undefined,
): string =>
  `pending-request:${orderId}:${paymentIntentId ?? ""}:${
    amount === "whole-intent" ? amount : Math.max(0, Math.round(Number(amount ?? 0)))
  }:${Math.max(0, Math.round(Number(settledMinor ?? 0)))}`;

import { refundLabelFor, type RefundState } from "@packages/utils/refund-copy";

/**
 * The states `refundLabelFor` has a word for, in the same order the copy module lists
 * them. A value outside this list is still a state the order carries, so it is printed
 * as it is rather than dropped: silence about a refund state is the defect this screen
 * had, and a label invented for a value nobody wrote copy for would be a guess about
 * money.
 */
const REFUND_STATES: readonly RefundState[] = [
  "refunded",
  "pending",
  "manual",
  "manual_pending",
  "manual_settled",
  "failed",
  "disputed",
];

const isRefundState = (value: string): value is RefundState =>
  (REFUND_STATES as readonly string[]).includes(value);

/**
 * The word the admin order screen prints beside "Refund:", or null for an order that
 * carries no refund state.
 *
 * The order still reads Paid in the database after a refund - nothing moves it off Paid -
 * so the status line cannot tell a refunded order from a paid one. This is the state the
 * payload already carries, in the buyer's own words: `refundLabelFor` is what the buyer's
 * order list prints, and a second vocabulary for the same money is how two screens come
 * to describe one refund two ways.
 *
 * A lost chargeback is the bank's loss record (`chargebackLostAt`, which the admin detail
 * view carries), not a refund status: the close leaves "disputed" behind on a plain dispute
 * and clears the status entirely when it cancels a queued refund, so the status alone says
 * nothing about whether the money is gone.
 */
export const adminRefundStateWord = (
  refundStatus: string | null | undefined,
  chargebackLostAt?: string | Date | null,
): string | null => {
  // The loss first, whatever the status says, because the status is not the record of it.
  // The lost-chargeback close writes `chargebackLostAt` and, when it cancels a queued
  // refund in the same transaction, clears `refundStatus` to null - so the order that
  // really lost a chargeback can arrive here with no refund status at all, and reading the
  // status first printed nothing for exactly that row. A dispute still in flight has no
  // loss recorded, so the two cannot be confused in the other direction.
  //
  // "Chargeback lost" is the seller's own word for this row (their card's status text says
  // "chargeback lost"), not a second one: the two screens describe one bank decision.
  if (chargebackLostAt) return "Chargeback lost";
  const state = (refundStatus ?? "").trim();
  if (!state) return null;
  return isRefundState(state) ? refundLabelFor(state) : state;
};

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
  // The provider could not be read. `refundLabelFor` has a word for it, and a list that
  // omits it is what makes the screen print the raw token instead.
  "unverified",
  "manual",
  "manual_pending",
  "manual_settled",
  "failed",
  // The fold's word for a partial refund, added with the member itself. An order's
  // refundStatus column never holds it - it is a money state - but this list's contract is
  // the copy module's member set, and a member missing here prints the raw token if a
  // payload ever carries one.
  "partly_refunded",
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
 * view carries), not a refund status: the close clears the status on the two paths that act
 * on one, so the row that lost the money usually arrives with no refund status at all, and a
 * row that reached the close with any other status keeps it beside the loss. A "disputed"
 * status beside a loss is legacy data from rows closed before the clear existed. The status
 * alone says nothing about whether the money is gone.
 */
export const adminRefundStateWord = (
  refundStatus: string | null | undefined,
  chargebackLostAt?: string | Date | null,
): string | null => {
  // The loss first, whatever the status says, because the status is not the record of it.
  // The lost-chargeback close writes `chargebackLostAt` and clears `refundStatus` on the two
  // paths that act on one (reconciliation.ts:845-854, :817-827) - so an ordinary lost
  // chargeback arrives here with no refund status at all, and reading the status first printed
  // nothing for exactly that row. A row that reached the close with any other status keeps it
  // beside the loss. A dispute still in flight has no loss recorded, so the two cannot be
  // confused in the other direction.
  //
  // "Chargeback lost" is the seller's own word for this row (their card's status text says
  // "chargeback lost"), not a second one: the two screens describe one bank decision.
  if (chargebackLostAt) return "Chargeback lost";
  const state = (refundStatus ?? "").trim();
  if (!state) return null;
  return isRefundState(state) ? refundLabelFor(state) : state;
};

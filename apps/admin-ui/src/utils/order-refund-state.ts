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
 * A lost chargeback keeps `refundStatus: "disputed"` for good, so both it and a dispute
 * still in flight read "Payment disputed" here. Telling them apart needs the bank's loss
 * record (`chargebackLostAt`), which the admin audience's view does not carry today.
 */
export const adminRefundStateWord = (refundStatus: string | null | undefined): string | null => {
  const state = (refundStatus ?? "").trim();
  if (!state) return null;
  return isRefundState(state) ? refundLabelFor(state) : state;
};

/**
 * Whether a further refund payment is committed and not yet paid.
 *
 * The buyer's order page used to promise "we are finishing the rest of the refund" on any row
 * whose settled figure was below the total. That is an arithmetic remainder, not an agreement:
 * it fired on a row where a case had been decided for part of the order and closed, and on a row
 * where an operator had attributed a provider refund by hand while the case was still awaiting
 * the seller - in the second, the line directly above the promise said the shop was still looking
 * at it. Nothing was in flight on either row, and a buyer who reads it waits for money nobody
 * decided to send.
 *
 * What the sentence is entitled to claim is that a payment is committed and unpaid, and the row
 * says that one way: a refund state that means "held, not settled". These are the four the ledger
 * reserves money against - `RESERVATION_REFUND_STATES` in packages/utils/seller-ledger.ts - named
 * again here rather than imported, because this module is read by a client component and the
 * ledger module is not. `tests/unit/refund-in-flight.spec.ts` asserts the two lists are the same
 * four, so the copy cannot drift from the set the hold is computed from.
 *
 * The obligation figure, `refundOwedMinor`, would be the other candidate. It is not in the buyer's
 * order payload at all, and widening that read for a sentence is a bigger change than the sentence
 * is worth; more to the point, a reservation state IS the row saying a payment is committed and
 * unpaid, while an owed figure can be set with nothing in flight behind it.
 *
 * The case's own state is read as well as the order's, because a hand payout is queued on the
 * case: `manual_pending` there is money a person has agreed to send and has not sent.
 */
import type { RefundState } from "./refund-copy";

const IN_FLIGHT_REFUND_STATES = ["manual_pending", "pending", "manual", "unverified"] as const;

export type RefundInFlightInput = {
  /** The order's own refund state, as the buyer's detail route sends it. */
  refundStatus?: string | null;
  /** The case's refund state, when there is a case on the order. */
  caseRefundStatus?: string | null;
};

/**
 * The state, trimmed the way every reader of these columns trims it.
 *
 * Exported because it is the one read every question about a refund status should be asked of:
 * the in-flight gate, the hand family in `refund-copy`, and the page's own suppressors. Three
 * membership tests on the same column disagreeing about whitespace is how a padded status passed
 * the gate, failed both suppressors and printed no state sentence at all - and a normaliser each
 * of them calls is what stops the next reader from forgetting it.
 */
export const stateOf = (value: unknown): string => String(value ?? "").trim();

/**
 * Is this column one of `states`, read through `stateOf`?
 *
 * The pair, so no raw value meets a state list again. The trim stays visible in `stateOf` rather
 * than being folded in here, and the list is typed to `RefundState`, so a list that names a word no
 * writer produces is a compile error rather than a membership test that can never be true.
 */
export const isRefundState = (value: unknown, states: readonly RefundState[]): boolean =>
  // The comparison is against strings because `value` is a raw column: the type is on the list, not
  // on what the database handed us.
  (states as readonly string[]).includes(stateOf(value));

/**
 * The states that are a caution rather than a confirmation: the provider has not said the money
 * came back. Kept here beside the gate because it is the other question the page asks of a refund
 * status, and a question asked inline in a component can only be tested through a render that may
 * not reach it.
 */
const UNCONFIRMED_REFUND_STATES = ["pending", "unverified"] as const;

/**
 * True when the state on the order or on its case is one of those cautions.
 *
 * Exported for the same reason `stateOf` is: the page's suppression is a question about a refund
 * status, and it is asked here so it can be called directly rather than through a render.
 */
export const refundStateUnconfirmed = (input: RefundInFlightInput): boolean => {
  const order = stateOf(input.refundStatus);
  const onCase = stateOf(input.caseRefundStatus);
  const unconfirmed = (state: string) =>
    (UNCONFIRMED_REFUND_STATES as readonly string[]).includes(state);
  return unconfirmed(order) || unconfirmed(onCase);
};

/**
 * True when a refund payment is committed and unpaid, on the order or on its case.
 *
 * False for an empty or unknown state on purpose: a state this build does not know is not a
 * promise, and the sentence is absent rather than guessed.
 */
export const refundInFlight = (input: RefundInFlightInput): boolean => {
  const order = stateOf(input.refundStatus);
  const onCase = stateOf(input.caseRefundStatus);
  const inFlight = (state: string) => (IN_FLIGHT_REFUND_STATES as readonly string[]).includes(state);
  return inFlight(order) || inFlight(onCase);
};

/** The four states, for the spec that compares them with the ledger's set. */
export const IN_FLIGHT_REFUND_STATE_LIST: readonly string[] = IN_FLIGHT_REFUND_STATES;

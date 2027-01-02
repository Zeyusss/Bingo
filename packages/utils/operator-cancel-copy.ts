/**
 * The operator's copy for the money actions whose failure has no server sentence.
 *
 * Every other refusal in this tree is written by the server and read off the answer. This one is
 * the opposite case: the request never reached a route - a dropped connection, a proxy error, a
 * timeout - so there is nothing to quote, and the screen has to say something true without one.
 *
 * It lives here, beside the other money copy rather than in the page, for the reason the surface
 * gate exists: a money sentence composed at a screen is a second place for the wording to live,
 * and the next screen would cite it as precedent. `scripts/money-refusal-surface.js` lists this
 * file among the modules that are allowed to hold such sentences, so writing one here is the
 * sanctioned way and writing one anywhere else is still a finding.
 *
 * What it may not do is reassure: the operator must not read "nothing was changed" as a promise
 * about a request that may yet have landed. It says what they can do next instead.
 */
export const OPERATOR_CANCEL_UNREACHED =
  "The cancel did not reach the order. Reload this page and check the order before trying again.";

/**
 * The same failure on the buyer's request to look at a decided case again: the operator refused it
 * and the answer never came back, so there is nothing to quote.
 *
 * It said "Nothing was changed" before it lived here, and that is the sentence the doctrine above
 * forbids: an unreached request may have landed, so the operator must not read a promise about it.
 * It says what to do next instead - and the reload is not decoration: the panel re-reads the case on
 * it, which is what turns "did it land?" into a fact on the screen.
 */
export const OPERATOR_REOPEN_REFUSAL_UNREACHED =
  "The refusal did not reach the case. Reload this page and check the request before trying again.";

/**
 * What the operator is told after the cancel landed, derived from the route's own answer.
 *
 * The notice this replaces was one sentence for every outcome, and it was false in the ordinary
 * case: it said the refund "is in the refunds queue for a person to settle", but `cancelOrder`
 * sends a Paid order's refund to the provider at that moment - the queue is only the manual arms
 * (no provider payment on record, a total that does not price a refund, a provider that refused
 * the send). A sentence that describes the exception as the rule tells the operator that nobody
 * has to act when the money is already gone, and tells them a person is on it when a person is.
 *
 * The state comes from the route's `refund` object rather than from a second reading of the
 * order here: `refunded` is money the provider has sent, `pending` is a refund it holds and the
 * reconciliation job keeps checking, `manual` is a refund no automatic path will send again, and
 * an absent `refund` is an order with nothing to give back (cash on delivery, or nothing charged).
 */
export type OperatorCancelRefundState = "sent" | "pending" | "manual" | "none";

export const OPERATOR_CANCEL_REFUND_STATE = (refund: unknown): OperatorCancelRefundState => {
  const answer = (refund ?? {}) as { refunded?: unknown; pending?: unknown; manual?: unknown };
  if (answer.manual === true) return "manual";
  if (answer.refunded === true) return "sent";
  if (answer.pending === true) return "pending";
  return "none";
};

const CLOSED = (reference: string) =>
  `Order ${reference} is cancelled: the units are back in the seller's stock and any coupon on it is released.`;

/**
 * The notice for each state. A `manual` refund is the only one that needs a person, and it is the
 * only one that says so; the others say what happened to the money and stop.
 */
export const OPERATOR_CANCEL_SETTLED = (input: { reference: string; refund: OperatorCancelRefundState }): string => {
  const closed = CLOSED(input.reference);
  switch (input.refund) {
    case "sent":
      return `${closed} The refund was sent back through the payment provider.`;
    case "pending":
      return `${closed} The provider has the refund and has not paid it out yet; the reconciliation job keeps checking it.`;
    case "manual":
      return `${closed} The refund did not go out automatically, so a person has to settle it from the refunds queue.`;
    default:
      return `${closed} No refund is owed on it.`;
  }
};

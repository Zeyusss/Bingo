// Whether a buyer's cancel is refused because of the order's refund state.
//
// One rule, two readers, and the reason it lives here: the buyer's card decided whether to
// draw the Cancel button from its own list of money-outcome kinds, and the route refused from
// `order.refundStatus != null`. Two descriptions of one rule drift the moment a state is added
// to either, and the shape of the drift is a button that always comes back 409 - which is what
// row 2101 was: a fully refunded order offered a Cancel that the route refused, and every
// refund_pending, manual, unverified and failed row with it.
//
// So the card asks this question instead of naming kinds, and the route asks the same one. A
// refund state that is set means the claim the cancel takes would overwrite it: the claim sets
// refundStatus to "pending", a refund is issued, and on a dispute the bank takes the money back
// too. That is why any non-null status refuses, not a list of the ones that look dangerous.
export const refundStateRefusesCancel = (refundStatus: string | null | undefined): boolean =>
  refundStatus != null;

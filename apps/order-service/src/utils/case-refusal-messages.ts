// The sentences a case refusal answers with, where a screen has to say the same thing.
//
// A refusal that a screen can predict has to be written twice: once by the route that answers it and
// once by the read that decides whether to offer the control at all. Two copies drift, and the drift
// is a person reading one refusal in two voices - so the sentence lives here, in a module with no
// imports, and both readers and the case that pins them name it rather than retyping it.

/**
 * The settle route's second refusal on a refunded order: a hand payout is recorded on the order and
 * another of its cases was already settled by that transfer, so closing this one as "already paid"
 * would record one transfer against two cases.
 */
export const HAND_PAYOUT_SECOND_CASE_MESSAGE =
  "This order already has a case settled with a hand payout, and this check matches that payout to the order rather than to the case it settled. Closing this one as already paid would record one transfer against two cases. Nothing was written: read the other case on this order before paying anything.";

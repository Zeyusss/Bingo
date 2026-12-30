// What a delivered order has to be for the buyer to report a problem with it, named once.
//
// The report route and the page that posts to it used to answer this question separately: the route
// asked for `Pending`, and the page asked for `Pending` again before it would post. A cash order
// completes into `Pending` and a card order into `Paid` (`shared.ts:1020`, the same call writing two
// different facts), so both asked a question a card order never answers, and a card order could not
// be reported at all - the page's copy of the condition refused it before the request left the
// browser, which no test on the route could see.
//
// One list and one predicate, read by the gate, by the claims and by the page, is the only
// arrangement where the button and the door cannot disagree. The predicate is derived from the list
// rather than written out beside it: a predicate that spells its own two statuses is the same defect
// one level down, and it is silent - the claim reads the list, the gate reads the literal, and a
// status added to one of them changes half the route with every case still green.
//
// The status list is about the order's state alone: the payment method decides who sends the money
// back, which is the resolution's question, not this one.

export const DELIVERY_DISPUTE_OPEN_STATUSES: string[] = ["Pending", "Paid"];

// The columns that must be empty for a delivered order to be reported, because the dispute's own
// claim requires them empty and a dispute opened on a row that fails that claim can never be closed.
// `refundStatus` is written by every path that refunds, so its absence is the proof that the order's
// money has not been dealt with: the resolution claims on it on both arms, and a report on a row
// that already carries it opens a dispute that answers 409 on every arm and leaves the buyer's
// banner up for good. Both claims build their `unset` conditions from this list, so the door that
// opens the dispute and the door that closes it ask the same question.
export const DELIVERY_DISPUTE_UNSET_COLUMNS: string[] = ["refundStatus"];

export const canReportDeliveryProblem = (
  order?: { status?: string | null; refundStatus?: string | null } | null
): boolean => {
  if (typeof order?.status !== "string") return false;
  if (!DELIVERY_DISPUTE_OPEN_STATUSES.includes(order.status)) return false;
  return DELIVERY_DISPUTE_UNSET_COLUMNS.every((column) => !(order as Record<string, unknown>)[column]);
};

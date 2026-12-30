// The order statuses a delivered order can be reported in, named once.
//
// The report route and the page that posts to it used to answer this question separately: the route
// asked for `Pending`, and the page asked for `Pending` again before it would post. A cash order
// completes into `Pending` and a card order into `Paid` (`shared.ts:1020`, the same call writing two
// different facts), so both asked a question a card order never answers, and a card order could not
// be reported at all - the page's copy of the condition refused it before the request left the
// browser, which no test on the route could see.
//
// One predicate, imported by both, is the only arrangement where the button and the door cannot
// disagree about it. It is deliberately about the status alone: the method decides who sends the
// money back, which is the resolution's question, not this one.
export const DELIVERY_DISPUTE_OPEN_STATUSES: string[] = ["Pending", "Paid"];

export const canReportDeliveryProblem = (status?: string | null): boolean =>
  status === "Pending" || status === "Paid";

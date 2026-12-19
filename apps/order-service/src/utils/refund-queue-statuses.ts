// The order states that put a row in the refund queue a person works.
//
// It lives here rather than on the controller because two places decide from it: the queue's own
// query (`orders.ts`) and the reinstatement arm that decides whether a skipped row is a person's
// problem (`case-refund-reinstated.ts`). Spelled twice, the queue could gain a third state and
// leave the arm silently behind - the arm would keep quiet about a row the queue now lists, which
// is the shape this constant exists to make impossible. The controller re-exports it, so every
// existing import is unchanged.
export const REFUND_QUEUE_STATUSES = ["manual", "manual_pending"] as const;

/**
 * The states the queue *lists*, which is not the same question as the list above.
 *
 * `REFUND_QUEUE_STATUSES` answers "is this refund already a person's to pay out?", and the
 * reinstatement arm reads it that way: a row in it has a payout waiting, so a released reservation
 * behind it is not a person's problem. An `unverified` row is the opposite shape - nobody has been
 * able to read it at the provider, so there is nothing queued and nothing paid - and folding it
 * into that list would make the arm report a reservation as "already queued" on a row where no
 * payout exists.
 *
 * It is listed all the same, because the route that settles it exists and nothing else reaches it:
 * `orders.ts` says "check the provider, then settle it" to a person who has no screen to do it on.
 * So the queue reads this list, the arm keeps the other, and the two differ by exactly the state
 * whose meaning differs. A future state joins one or the other deliberately, and the body that adds
 * it has to say which question it answers.
 */
export const REFUND_QUEUE_LISTED_STATUSES = [...REFUND_QUEUE_STATUSES, "unverified"] as const;

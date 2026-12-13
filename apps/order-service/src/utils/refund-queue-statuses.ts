// The order states that put a row in the refund queue a person works.
//
// It lives here rather than on the controller because two places decide from it: the queue's own
// query (`orders.ts`) and the reinstatement arm that decides whether a skipped row is a person's
// problem (`case-refund-reinstated.ts`). Spelled twice, the queue could gain a third state and
// leave the arm silently behind - the arm would keep quiet about a row the queue now lists, which
// is the shape this constant exists to make impossible. The controller re-exports it, so every
// existing import is unchanged.
export const REFUND_QUEUE_STATUSES = ["manual", "manual_pending"] as const;

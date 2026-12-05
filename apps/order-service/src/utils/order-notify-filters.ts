import { unset } from '@packages/libs/mongo/unset';

// The filters on the confirmation mail's optional columns, in one place and as
// pure functions: the sweep reads with them, claims with them, and the admin
// resend writes with them. They are exported so a test can assert the clause
// shape without a database, because a wrong shape here does not throw. It runs,
// matches nothing, and the feature silently does nothing.
//
// On Mongo an unwritten field is absent, not null. The claim writes only
// notifyPendingAt, so notifiedAt, notifyAbandonedAt, notifyLeaseUntil and
// refundStatus are missing on the orders this code exists for, and Prisma's
// plain `{ field: null }` matches none of them. Every one of them goes through
// unset().

// A status the sweep never mails: a buyer who cancelled, an abandoned checkout
// or one that never paid is not owed a confirmation.
export const NO_CONFIRMATION_STATUSES = ['Cancelled', 'abandoned', 'pending_payment'];

// A lease is free when nothing holds it: absent, null, or expired.
export const leaseFree = (now: Date) => ({
  OR: [{ notifyLeaseUntil: { isSet: false } }, { notifyLeaseUntil: null }, { notifyLeaseUntil: { lt: now } }],
});

// An order is due when the claim marked it and nothing has been sent yet. The
// status clause is what stops a buyer who cancelled (or was refunded) within the
// two minutes before the sweep from being told their order was placed.
//
// refundStatus is in the clause because a refund made in the Stripe dashboard
// writes refundStatus and leaves status Paid: without it the buyer is told their
// order was placed after their money came back.
export const stillOwed = (now: Date) => ({
  notifyPendingAt: { not: null },
  status: { notIn: NO_CONFIRMATION_STATUSES },
  AND: [unset('notifiedAt'), unset('notifyAbandonedAt'), unset('refundStatus'), leaseFree(now)],
});

// The admin resend puts a given-up order back in front of the sweep. It is the
// sweep's own conditions for one order, so the route cannot queue something the
// sweep will then refuse to send, and cannot steal a lease from a run that is
// mid-send. An order that was never notified has notifiedAt absent, which is
// what unset() is for.
export const resendableWhere = (orderId: string, now: Date) => ({
  id: orderId,
  // isDeleted is required on orders, so a plain false is the right test here,
  // and it closes the read-then-delete window: the route reads the order first,
  // and a delete landing in between must not be queued for a mail.
  isDeleted: false,
  status: { notIn: NO_CONFIRMATION_STATUSES },
  AND: [unset('notifiedAt'), unset('refundStatus'), leaseFree(now)],
});

// A give-up may only land on an order that is still out of attempts. The sweep
// decides to give up from a read, and an admin resend can zero the attempts
// between that read and this write: without the attempts clause the stale
// give-up re-abandons an order the resend just re-queued, and the buyer never
// gets the mail the admin was told was queued.
export const giveUpWhere = (ids: string[], maxAttempts: number) => ({
  id: { in: ids },
  notifyAttempts: { gte: maxAttempts },
});

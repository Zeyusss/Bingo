import { unset } from '@packages/libs/mongo/unset';

const DAY_MS = 24 * 60 * 60 * 1000;

// Who gets an admin digest: the role, and nothing else. The two flags are
// decided in code, by isActiveAdmin below.
export const ADMIN_ROLE_WHERE = { role: 'admin' as const };

// users.isDeleted and users.isBlocked are required booleans, and Prisma's Mongo
// connector will not return a document that does not carry a required field,
// whatever the operator. Measured against a real replica set with three admin
// rows - one written before the columns existed, one with both false, one
// isDeleted:true - role-only returns all three, while `isDeleted: false`,
// `isDeleted: { not: true }` and `NOT: [{ isDeleted: true }]` each return the
// same one row. A raw aggregation with `$ne: true` does match the row without
// the flags, so the operator is not the problem: the connector is. Only a query
// that never names the field reaches that row, which is why the query is
// role-only and the flags are applied here. scripts/backfill-legacy-defaults.mjs
// documents the same limit for other collections.
//
// A row with the flags absent reads as active, which is what the column defaults
// would have said about it.
export const isActiveAdmin = (user: { isDeleted?: boolean | null; isBlocked?: boolean | null }) =>
  !user.isDeleted && !user.isBlocked;

// Thirty-minute capped checkout + challenge grace is measured in minutes.
// Forty-eight hours leaves room for provider incidents, then asks a person.
export const UNRESOLVED_INTENT_AFTER_MS = 2 * DAY_MS;

// Deliberately no isDeleted predicate here. A Prisma predicate on a required
// field cannot match a row written before that field existed (see isActiveAdmin
// above), so `isDeleted: false` would silently hide exactly the oldest rows this
// report exists to surface. A soft-deleted order that still holds an unresolved
// payment intent is still a human's problem, so the report includes it instead
// of filtering it out. Nothing is written from this where.
export const unresolvedIntentAgeWhere = (now: number) => ({
  status: { in: ['pending_payment', 'abandoned'] },
  createdAt: { lte: new Date(now - UNRESOLVED_INTENT_AFTER_MS) },
  // `{ not: null }` on purpose, and the opposite of the unset() convention used
  // for optional columns: $ne: null excludes a missing field, which is what this
  // report wants, because an order with no intent at all is the cleanup's own
  // case and not an unresolved one. Do not "fix" it into an isSet arm.
  paymentIntentId: { not: null },
});

// These are operational clocks, not a promised delivery date or a refund
// deadline. createdAt is stable; updatedAt moves for unrelated job writes.
//
// isDeleted stays in this where, unlike the intent report: a soft-deleted order
// is out of the delivery clock by definition, and nagging a seller about one is
// the wrong kind of noise. The gap that leaves is a row written before
// orders.isDeleted existed, which no Prisma predicate can reach. The fix is
// scripts/backfill-legacy-defaults.mjs, which sets the default on those rows
// except the ones that carry deletedAt, which it skips on purpose so a deleted
// order never comes back as live; those stay outside this clock even after it
// runs, and nothing here reports them as what they are. They are the same rows the
// unresolved-intent digest names without a marker (see reportUnresolvedIntents
// in ./lifecycle-alerts.ts).
export const undeliveredCardWhere = (now: number, days = 5) => ({
  status: 'Paid', paymentMethod: 'Credit Card', isDeleted: false,
  createdAt: { lte: new Date(now - days * DAY_MS) },
  AND: [{ OR: [unset('deliveryStatus'), { deliveryStatus: { not: 'Delivered' } }] }],
});

// The seller's reminder is for an order still waiting on the seller: paid, and
// not yet handed to the carrier. Once the order is Shipped, Out for Delivery,
// Delivered or Cancelled it has left that state and the reminder stops; the
// admin digest (undeliveredCardWhere, above) still watches a shipped order that
// never arrives. Absent reads as Ordered, like everywhere else, so it stays in.
export const REMINDER_WAITING_STATUSES = ['Ordered', 'Packed'];
export const REMINDER_CAP = 3;
export const awaitingShipmentCardWhere = (now: number, days = 5) => ({
  status: 'Paid', paymentMethod: 'Credit Card', isDeleted: false,
  createdAt: { lte: new Date(now - days * DAY_MS) },
  AND: [{ OR: [unset('deliveryStatus'), { deliveryStatus: { in: REMINDER_WAITING_STATUSES } }] }],
});

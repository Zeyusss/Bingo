import { unset } from '@packages/libs/mongo/unset';
import { CARD_METHOD_LABELS } from '@packages/utils/payment-method';

// One definition of an active admin, shared with the recipient rule in the notify
// package. Re-exported so this module's importers keep their import; the
// definition moved because the package cannot import from an app.
export { ADMIN_ROLE_WHERE, isActiveAdmin } from '@packages/libs/notify/admin-active';

const DAY_MS = 24 * 60 * 60 * 1000;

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
  status: 'Paid', paymentMethod: { in: [...CARD_METHOD_LABELS] }, isDeleted: false,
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
  status: 'Paid', paymentMethod: { in: [...CARD_METHOD_LABELS] }, isDeleted: false,
  createdAt: { lte: new Date(now - days * DAY_MS) },
  AND: [{ OR: [unset('deliveryStatus'), { deliveryStatus: { in: REMINDER_WAITING_STATUSES } }] }],
});

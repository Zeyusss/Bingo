import { unset } from '@packages/libs/mongo/unset';

const DAY_MS = 24 * 60 * 60 * 1000;
// Thirty-minute capped checkout + challenge grace is measured in minutes.
// Forty-eight hours leaves room for provider incidents, then asks a person.
export const UNRESOLVED_INTENT_AFTER_MS = 2 * DAY_MS;

export const unresolvedIntentAgeWhere = (now: number) => ({
  status: { in: ['pending_payment', 'abandoned'] },
  isDeleted: false,
  createdAt: { lte: new Date(now - UNRESOLVED_INTENT_AFTER_MS) },
  paymentIntentId: { not: null },
});

// These are operational clocks, not a promised delivery date or a refund
// deadline. createdAt is stable; updatedAt moves for unrelated job writes.
export const undeliveredCardWhere = (now: number, days = 5) => ({
  status: 'Paid', paymentMethod: 'Credit Card', isDeleted: false,
  createdAt: { lte: new Date(now - days * DAY_MS) },
  AND: [{ OR: [unset('deliveryStatus'), { deliveryStatus: { not: 'Delivered' } }] }],
});

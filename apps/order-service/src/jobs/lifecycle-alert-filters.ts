const DAY_MS = 24 * 60 * 60 * 1000;
// Thirty-minute capped checkout + challenge grace is measured in minutes.
// Forty-eight hours leaves room for provider incidents, then asks a person.
export const UNRESOLVED_INTENT_AFTER_MS = 2 * DAY_MS;

export const unresolvedIntentAgeWhere = (now: number) => ({
  status: { in: ['pending_payment', 'abandoned'] },
  isDeleted: false,
  createdAt: { lte: new Date(now - UNRESOLVED_INTENT_AFTER_MS) },
  // A present reference is required; absent/null references remain eligible
  // for the existing safe cleanup and must not generate these alerts.
  paymentIntentId: { not: null },
});

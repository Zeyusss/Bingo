// What the receipt sweep does with a delivered COD order, decided once.
//
// The sweep used to decide this inline, and the decision had a hole: the auto-confirm at
// seven days required nothing but the delivered timestamp, so a buyer whose reminder never
// went out had their order moved Pending -> Paid after the window - money changing hands on
// a confirmation nobody asked for (register row 669).
//
// The fix is not "require the reminder", because a reminder whose send fails for a reason
// specific to its row would then strand that order forever: it never earns, so no wallet
// credit and no release clock, and the only trace would be a log line repeating hourly. It
// is "require an attempt, recorded" - one failed try is enough for the confirm to proceed,
// and the reminder keeps being retried on its own stamp.
//
// What the confirm releases, and why an attempt is enough: a confirmed COD order is a Paid,
// Delivered order, and that pair is what lets the seller ledger write the earning
// (seller-ledger-write.ts:376-381) and start its release clock (seller-ledger.ts:178). So a
// failed send still confirms, and the seller's money is released on a buyer nobody reached.
// That is deliberate, and the buyer's position is what makes it acceptable: the
// delivery-dispute route closes at confirmation (it requires status Pending), but the case
// route does not read status at all (case-rules.ts:caseEligibility), so the buyer can still
// open a case inside the return window and the refund machinery reverses the earning. The
// alternative - hold the order until a person acts - is the stuck class this fix exists to
// remove, one layer down.
//
// Both arms matter, and the second one is the common case:
//   - attempt recorded, or sent stamp set. A row reminded before the attempt column existed
//     plainly had an attempt, and saying so needs no backfill; a plain "attempt not null"
//     gate would strand every order reminded before today.
//   - neither, past the window: it falls through to the reminder branch and gets asked now,
//     recording the attempt on either outcome, and confirms on the next hourly run of this job
//     ('17 * * * *'), so the wait is under an hour rather than a day. In seller-facing terms a
//     legacy order experiences one more reminder and an hour's delay, not a confirmation nobody
//     asked for.
export const RECEIPT_REMINDER_AFTER_MS = 5 * 24 * 60 * 60 * 1000;
export const RECEIPT_AUTO_CONFIRM_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export type ReceiptConfirmStep = "confirm" | "remind" | "wait";

export type ReceiptConfirmOrder = {
  deliveredAt: Date | string | null;
  deliveryConfirmReminderSentAt?: Date | string | null;
  deliveryConfirmReminderAttemptedAt?: Date | string | null;
};

const at = (value: Date | string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
};

export const receiptConfirmStep = (order: ReceiptConfirmOrder, nowMs: number): ReceiptConfirmStep => {
  const delivered = at(order.deliveredAt);
  // A row with no delivery date cannot be aged, and the page filter excludes those - so
  // this is a caller defect rather than a row to guess at. Waiting is the answer that
  // cannot move money on a value that is not there.
  if (delivered === null) return "wait";

  const deliveredMs = nowMs - delivered;
  const reminded = at(order.deliveryConfirmReminderSentAt) !== null;
  const attempted = at(order.deliveryConfirmReminderAttemptedAt) !== null;

  if (deliveredMs >= RECEIPT_AUTO_CONFIRM_AFTER_MS && (attempted || reminded)) return "confirm";
  if (!reminded && deliveredMs >= RECEIPT_REMINDER_AFTER_MS) return "remind";
  return "wait";
};

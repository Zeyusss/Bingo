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
// What the attempt gate still let through, and what this now refuses: an order that was
// reminded or attempted but whose cash the courier never handed over was confirmed anyway, so
// the order read Paid while the ledger held no earning for it - the earning path is gated on
// the remittance (recordCashRemittance, wallet.ts), so the status was ahead of the money. The
// confirm arm now also requires `cashRemittedAt`. What that strands is counted and warned by
// the repair pass (seller-ledger-repair.job.ts, the stranded-cash arm), because withholding
// that nothing reports is how a hold turns into a hole.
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
import { isCashOnDelivery } from "@packages/utils/payment-method";

export const RECEIPT_REMINDER_AFTER_MS = 5 * 24 * 60 * 60 * 1000;
export const RECEIPT_AUTO_CONFIRM_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export type ReceiptConfirmStep = "confirm" | "remind" | "wait";

export type ReceiptConfirmOrder = {
  deliveredAt: Date | string | null;
  deliveryConfirmReminderSentAt?: Date | string | null;
  deliveryConfirmReminderAttemptedAt?: Date | string | null;
  /**
   * When the courier's cash for this order reached the platform (orders.cashRemittedAt,
   * written by recordCashRemittance). A cash order earns nothing until this is set, so the
   * confirm arm may not fire without it.
   */
  cashRemittedAt?: Date | string | null;
  /** The order's payment method, so a card order is not asked for a remittance it can never have. */
  paymentMethod?: string | null;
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

  // The confirm is gated on the cash having been recorded, not only on the age and the
  // attempt. A COD order whose cash was never recorded has no earning row, because the writer
  // refuses to earn without a remittance (seller-ledger-write.ts), so confirming it marked the
  // order Paid with nothing behind the money: a status that told the buyer and the seller
  // something the money path did not back. The reminder arm below is untouched - a buyer who
  // has not confirmed delivery should still be asked.
  const cashOrder = isCashOnDelivery(order.paymentMethod);
  if (
    deliveredMs >= RECEIPT_AUTO_CONFIRM_AFTER_MS &&
    (attempted || reminded) &&
    (!cashOrder || at(order.cashRemittedAt) !== null)
  ) {
    return "confirm";
  }
  if (!reminded && deliveredMs >= RECEIPT_REMINDER_AFTER_MS) return "remind";
  return "wait";
};

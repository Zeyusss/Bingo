// What the receipt sweep does with a delivered COD order, decided once.
//
// The sweep used to decide this inline, and the decision had a hole: the auto-confirm at
// seven days required nothing but the delivered timestamp, so a buyer whose reminder never
// went out had their order moved Pending -> Paid after the window - money changing hands on
// a confirmation nobody asked for (register row 669).
//
// The fix is not "require an attempt, recorded", and that was the first version of it. An
// attempt is written by a send that FAILED, so reading it as "we asked them" let one failed
// send confirm an order nobody was told about - and it read the failure as the asking. The
// gate is the sent stamp: only a reminder that reached the buyer confirms an order.
//
// What that costs, stated rather than hidden: an order whose send fails for a reason
// specific to its row now waits instead of confirming. It earns nothing, so no wallet credit
// and no release clock, and the seller's money is held until a person acts. That is the
// direction to fail in - money waiting is recoverable, money moving on a claim nobody made
// is not - and it is visible rather than silent: the run records Failed with the counts
// (job-run-status.ts), and the admin's order page says in words that the buyer was not
// reached. The reminder is retried on every run of the job, so a transient failure recovers
// by itself within the hour.
//
// The buyer's case route is why the earlier version was argued to be acceptable, and it is
// not enough on its own: caseEligibility does not read status, so a case is still open to a
// buyer confirmed unasked - but the reminder that failed is the message that would have told
// them the order was delivered and that they could answer. A remedy that depends on the
// buyer knowing is not a remedy in the case where the telling is what broke.
//
// What the attempt gate still let through, and what this now refuses: an order that was
// reminded or attempted but whose cash the courier never handed over was confirmed anyway, so
// the order read Paid while the ledger held no earning for it - the earning path is gated on
// the remittance (recordCashRemittance, wallet.ts), so the status was ahead of the money. The
// confirm arm now also requires `cashRemittedAt`. What that strands is counted and warned by
// the repair pass (seller-ledger-repair.job.ts, the stranded-cash arm), because withholding
// that nothing reports is how a hold turns into a hole.
//
// The attempt column stays, and it is a record rather than a gate: the job writes it when a
// send fails, the admin's order page shows it, and nothing here reads it. That is what makes
// "we tried and could not reach them" a fact a person can act on instead of a licence to
// confirm.
//
//   - sent stamp set: confirm once the window has passed. This is every row reminded before
//     the attempt column existed as well as every row reminded today, so no backfill is
//     needed.
//   - no sent stamp, past the reminder window: it is asked now, and confirms on the next
//     hourly run of this job ('17 * * * *') once the send lands - so the wait is under an hour
//     rather than a day.
//   - no sent stamp and the send keeps failing: it waits, and that is the point.
import { isCashOnDelivery } from "@packages/utils/payment-method";

export const RECEIPT_REMINDER_AFTER_MS = 5 * 24 * 60 * 60 * 1000;
export const RECEIPT_AUTO_CONFIRM_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export type ReceiptConfirmStep = "confirm" | "remind" | "wait";

export type ReceiptConfirmOrder = {
  deliveredAt: Date | string | null;
  deliveryConfirmReminderSentAt?: Date | string | null;
  /**
   * When a send was tried. Written by the job when the send FAILED, shown on the admin's order
   * page, and deliberately not read here: an attempt is not an asking.
   */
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
  // The sent stamp, and only the sent stamp. `deliveryConfirmReminderAttemptedAt` is written
  // by a send that failed, so it says the opposite of "the buyer was asked" and must not
  // license the confirm.
  const reminded = at(order.deliveryConfirmReminderSentAt) !== null;

  // The confirm is gated on the cash having been recorded, not only on the age and the
  // attempt. A COD order whose cash was never recorded has no earning row, because the writer
  // refuses to earn without a remittance (seller-ledger-write.ts), so confirming it marked the
  // order Paid with nothing behind the money: a status that told the buyer and the seller
  // something the money path did not back. The reminder arm below is untouched - a buyer who
  // has not confirmed delivery should still be asked.
  const cashOrder = isCashOnDelivery(order.paymentMethod);
  if (
    deliveredMs >= RECEIPT_AUTO_CONFIRM_AFTER_MS &&
    reminded &&
    (!cashOrder || at(order.cashRemittedAt) !== null)
  ) {
    return "confirm";
  }
  if (!reminded && deliveredMs >= RECEIPT_REMINDER_AFTER_MS) return "remind";
  return "wait";
};

/**
 * What a hand payout has to carry before it can be recorded (row 1442).
 *
 * A hand payout is money that left through a bank, a wallet or a counter, and the
 * only thing tying the ledger row to that transfer is the reference the rail gave
 * it. Recorded without one, the row is a promise with a figure on it: nothing can
 * be matched against a bank line, and a later reader - a person opening the case
 * months on, or the next settle that finds the row already settled and has to say
 * what paid it - cannot tell it from a payout that was never sent.
 *
 * The reference is required where the money is recorded and only there. The closes
 * that pay nobody (the bank already returned it, the provider already refunded it,
 * a hand payout was already recorded) have no transfer to name, and asking for a
 * reference on them would invite a made-up one, which is worse than an empty field.
 */

/** How much of a reference is kept. Long enough for a bank line's own reference. */
export const HAND_PAYOUT_REFERENCE_MAX = 200;

/** The reference as it is stored, or "" when there is no usable one. */
export const handPayoutReference = (raw: unknown): string => {
  if (raw === undefined || raw === null) return "";
  const text = String(raw).trim();
  return text ? text.slice(0, HAND_PAYOUT_REFERENCE_MAX) : "";
};

export const REFUND_AMOUNT_NOT_RECORDED = {
  code: 409 as const,
  reason: "refund_amount_not_recorded",
  message:
    "No payout was recorded. This order has no recorded refund amount. Leave it in the refund queue and do not pay from the order total.",
};

/**
 * What an admin reads when a settlement arrives without one.
 *
 * The workflow is send-then-record, so the person reading this has usually already
 * sent the money. The sentence says so and tells them not to send it again: an
 * instruction to settle again without that clause reads, to someone holding a
 * transfer they just made, as "the record failed, so the payment did" - and that
 * reading is the one that gets the buyer paid twice.
 *
 * It is one definition for both routes that record a hand payout (the case route
 * and the refund queue), so an admin meets the same rule on both screens.
 */
export const HAND_PAYOUT_REFERENCE_REQUIRED = {
  code: 400 as const,
  reason: "reference_required",
  message:
    "Nothing was written: a hand payout is recorded with the reference the transfer carries, and this settlement has none. If you have already sent the money, do not send it again - enter the reference from that transfer (the bank or wallet confirmation, or the receipt number) and record the settlement with it. If you have not sent it yet, send it first and record it with its reference.",
};

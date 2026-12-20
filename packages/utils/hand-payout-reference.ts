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

/**
 * What the settle route answers when an unverified refund is not acknowledged and no provider-only
 * read was asked for.
 *
 * The sentence it replaced named the recording control - "Confirm, then record it" - on a row whose
 * whole problem is that nobody had read the provider, so it told a person to record a payout before
 * anyone had asked. An earlier pass had rewritten it for pointing at the refund queue the reader was
 * already on, and that pass left the control's name; this one changes which control it names. The
 * check is the only control on the row that can change the answer.
 *
 * The recording control does not reach this sentence at all: the queue's recording arm adds
 * acknowledgeUnverified on every unverified row (apps/admin-ui/src/app/dashboard/refunds/page.tsx),
 * so it passes the gate. What meets this refusal is a caller posting neither field. Saying that
 * rather than the simpler story is the point, because the simpler story is a trap: a reader who
 * believes the recording control prints this sentence concludes the queue's acknowledgement is
 * redundant, removes it, and then the record path does meet the sentence - which sends them to the
 * check, and after "none" they still cannot record without the acknowledgement they just removed.
 *
 * A caller reaching the route directly still learns which control asks the provider, which is the
 * part that cannot be guessed from a field called acknowledgeUnverified.
 */
export const UNVERIFIED_REFUND_PROVIDER_UNREADABLE =
  'The provider has not been read for this refund, so nothing was recorded and this row is still in the queue. Use "Check provider refund" to read it before recording anything.';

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

// Where the buyer's money is, decided once for the whole card.
//
// The buyer's order card said three things at once on a chargeback-lost row: the stage line
// ("The shop has your payment and is getting the order ready"), the refund sentence ("There
// is no refund from us to wait for, because your bank has taken this payment back") and the
// figure under it ("Not confirmed back"). Each line read a different column - the stage line
// the event log, the sentence the loss columns, the figure the refund status - and nothing
// owned the question, so two of the three were false on the same screen.
//
// This is that owner. One value, derived from the signals the buyer's payload actually
// carries, and every reader on the card takes it rather than deciding for itself.
export type MoneyOutcome =
  | { kind: "not_charged" }
  | { kind: "with_the_shop" }
  // The bank clawed the payment back. Nothing about this order is owed, unconfirmed or
  // coming back: the money already left through the buyer's bank.
  | { kind: "taken_back_by_bank" }
  // A refund is owed or unconfirmed, and the platform still has the money.
  | { kind: "owed" }
  | { kind: "given_back"; inFull: boolean };

export const moneyOutcomeOf = (input: {
  moneyState?: string | null;
  refundStatus?: string | null;
  /** Which refund-sweep guard has stopped this row being asked again, when one has. */
  refundSweepStopped?: string | null;
  cashOnDelivery?: boolean;
}): MoneyOutcome => {
  // Nothing went through the platform, so nothing is owed back through it.
  if (input.cashOnDelivery) return { kind: "not_charged" };

  // The bank's clawback outranks every other reading. A loss row keeps whatever status it
  // had (reconciliation.ts writes the loss columns and never touches status), so the state
  // and the refund status can both still read as if the money were here or owed.
  if (input.refundSweepStopped === "chargebackLoss" || input.refundStatus === "disputed") {
    return { kind: "taken_back_by_bank" };
  }

  switch (String(input.moneyState ?? "")) {
    case "unpaid":
      return { kind: "not_charged" };
    case "refunded":
      return { kind: "given_back", inFull: true };
    case "partly_refunded":
      return { kind: "given_back", inFull: false };
    case "refund_pending":
    case "refund_manual":
    case "refund_unverified":
    case "refund_failed":
      return { kind: "owed" };
    default:
      // The log says money arrived and nothing has gone back: the shop has it.
      return { kind: "with_the_shop" };
  }
};

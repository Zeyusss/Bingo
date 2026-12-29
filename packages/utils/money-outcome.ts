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
import { stateOf } from "./refund-in-flight";
import { settledReachesTotal } from "./refund-copy";

export type MoneyOutcome =
  | { kind: "not_charged" }
  | { kind: "with_the_shop" }
  // The bank clawed the payment back. Nothing about this order is owed, unconfirmed or
  // coming back: the money already left through the buyer's bank.
  | { kind: "taken_back_by_bank" }
  // The bank is taking it back and has not decided. The refund status cannot tell this
  // apart from the loss above - `chargeback-order-writes.ts` writes "disputed" when the
  // dispute OPENS (`if (decision === "open")`) and writes "disputed" again when it is lost
  // (`won ? null : "disputed"`), so the column means "a dispute touched this order" and
  // nothing more. The loss is the other signal: the sweep's own stop, which the server
  // computes from the loss columns and sends as a token.
  | { kind: "disputed_open" }
  // A refund is owed or unconfirmed, and the platform still has the money.
  | { kind: "owed" }
  | { kind: "given_back"; inFull: boolean };

/**
 * Every kind, as a value, for the readers that have to walk all of them rather than test one.
 *
 * The union above is compile-time only, so a spec that has to prove a rule holds for every
 * kind would otherwise write the kinds out again and miss the next one. The assertion under
 * this array makes a kind added to the union and not here a compile error.
 */
export const MONEY_OUTCOME_KINDS = [
  "not_charged",
  "with_the_shop",
  "taken_back_by_bank",
  "disputed_open",
  "owed",
  "given_back",
] as const;

type MoneyOutcomeKindsAreComplete = Exclude<MoneyOutcome["kind"], (typeof MONEY_OUTCOME_KINDS)[number]>;
export const moneyOutcomeKindsAreComplete: MoneyOutcomeKindsAreComplete extends never ? true : never = true;

export const moneyOutcomeOf = (input: {
  moneyState?: string | null;
  refundStatus?: string | null;
  /** Which refund-sweep guard has stopped this row being asked again, when one has. */
  refundSweepStopped?: string | null;
  /**
   * The loss record, on the payloads that carry it. The buyer's response deliberately does
   * not: it sends the sweep's stop token instead, because the bank's figure is not a buyer's
   * business. Accepted here so a seller or admin reader can answer the same question.
   */
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
  cashOnDelivery?: boolean;
  /**
   * What the order's own columns record about the money, when the caller has them.
   *
   * The fold answers what this order's WRITERS did, and a refund that moved with no event behind
   * it - a replaced session, an out-of-band settlement - leaves it saying `unpaid` on a row whose
   * column records money that went back. The columns answer the other question, and this is the
   * one place they are read for it.
   */
  refundedMinor: number | null | undefined;
  refundSettledMinor: number | null | undefined;
  /** The order's total, in MAJOR units, which is what every payload carries and what the house helper expects. */
  totalMajor: number | null | undefined;
  /**
   * The mark that says the column cannot be priced. It means nobody knows whether this money
   * moved, so a reader that treats the column as clean revenue is wrong by definition.
   */
  refundUnattributedAt: Date | string | null | undefined;
}): MoneyOutcome => {
  // Nothing went through the platform, so nothing is owed back through it.
  if (input.cashOnDelivery) return { kind: "not_charged" };

  // Money the columns record, when the fold has not caught up - and only when it has not: this
  // fires on `unpaid` alone, so a row the fold already answered is never re-read from a column.
  //
  // The mark above blocks it: an unattributed row carries figures nobody can price, and reading
  // them would answer "given back" for money that may never have moved.
  if (columnsSpeakForMoney({ moneyState: input.moneyState, refundUnattributedAt: input.refundUnattributedAt })) {
    const settled = Math.max(0, Math.round(Number(input.refundSettledMinor ?? 0)));
    const committed = Math.max(0, Math.round(Number(input.refundedMinor ?? 0)));
    // The house comparison, not a second one beside it: it is the only place that knows the
    // settled figure is minor and the total is major, and a comparison written here from the two
    // raw numbers read 1.00 EGP of an 80.00 EGP order as refunded in full.
    if (settled > 0) return { kind: "given_back", inFull: settledReachesTotal(settled, input.totalMajor) };
    // Committed and not sent: the money is still the platform's to send, which is `owed`.
    if (committed > 0) return { kind: "owed" };
  }

  // The bank's clawback outranks every other reading. A loss row keeps whatever status it
  // had (reconciliation.ts writes the loss columns and never touches status), so the state
  // and the refund status can both still read as if the money were here or owed.
  //
  // "disputed" on its own is NOT the clawback. It is written when a dispute opens, before
  // the bank has decided anything, so treating the token as the loss told a buyer whose
  // dispute was still in flight that their money had already been taken. The loss is
  // identified by the loss itself: the sweep's stop token, or the loss columns when the
  // payload carries them.
  if (
    input.refundSweepStopped === "chargebackLoss" ||
    Boolean(input.chargebackLostAt) ||
    Number(input.chargebackLostMinor ?? 0) > 0
  ) {
    return { kind: "taken_back_by_bank" };
  }
  // Read through the one normaliser: a padded "disputed " is the same dispute, and read raw it
  // misses this arm and falls through to the money state, where a buyer whose bank is still
  // deciding is told the money is owed to them.
  if (stateOf(input.refundStatus) === "disputed") return { kind: "disputed_open" };

  switch (String(input.moneyState ?? "")) {
    case "unpaid":
      return { kind: "not_charged" };
    case "refunded":
      return { kind: "given_back", inFull: true };
    case "partly_refunded":
      return { kind: "given_back", inFull: false };
    case "refund_pending":
    case "manual_pending":
    case "refund_manual":
    case "refund_unverified":
    case "refund_failed":
      return { kind: "owed" };
    default:
      // The log says money arrived and nothing has gone back: the shop has it.
      return { kind: "with_the_shop" };
  }
};

/**
 * Whether a row's column figures may be priced at all: the mark clause alone.
 *
 * `refundUnattributedAt` means nobody knows whether this money moved, so a reader that prices the
 * column is wrong by definition. This is that clause on its own, and it exists because one of the
 * two readers asks only this question. `paidForSeller` has already returned for every state except
 * `unpaid`, so by the time it needs the columns the fold's silence is guaranteed and the state
 * clause of `columnsSpeakForMoney` can never fire on that path - a clause nobody can reach, and
 * therefore one no case could assert. Splitting it out is what makes the reader's question the
 * predicate's whole input, rather than a question it shares with a term that is always true there.
 */
export const columnsArePriceable = (row: { refundUnattributedAt?: Date | string | null }): boolean =>
  !row.refundUnattributedAt;

/**
 * Whether the money that should have come in did, for a reader that shows a seller "paid".
 *
 * The fold answers what this order's writers did, and it is right about that: a refund that moved
 * with no event behind it - a replaced session, a settlement out of band - leaves the log silent and
 * the fold saying `unpaid`. The columns are what record a movement, so where the fold is silent and
 * the row does not say its figures are unpriceable, they decide. `refundUnattributedAt` is that
 * mark: it means nobody knows whether this money moved, so it blocks the columns and the fold's
 * answer stands.
 *
 * A fold that names a state other than `unpaid` is never overridden: the log knows things the
 * columns do not - a cancellation, a dispute, a refund the provider answered unverified.
 *
 * No cash-on-delivery guard of its own, and the reason belongs to the caller. `moneyOutcomeOf`
 * answers `not_charged` for a COD row before it reads a column; this predicate has no such term. It
 * is sound only because the reservation it reads is written solely on a paid row - `pricesARefund`
 * (`order-cancel.ts`) requires `status === "Paid"` and no recorded chargeback loss - so a cash order
 * has nothing in `refundedMinor` for this to call paid. A writer that set that reservation on an
 * unpaid row would make this badge read "paid" over cash never collected, and the place to stop
 * that is the write: this is a dependency on it, not a second copy of the rule.
 */
export const columnsSpeakForMoney = (row: {
  moneyState?: string | null;
  refundUnattributedAt?: Date | string | null;
}): boolean => {
  // The narrow trigger, written once. The fold answers what this order's WRITERS did; a refund that
  // moved with no event behind it leaves it saying `unpaid` on a row whose columns record money that
  // went back. Only that silence is overridable - a fold naming anything else knows things the
  // columns do not - and the mark forbids even this: `refundUnattributedAt` means nobody knows
  // whether the money moved, so the columns cannot be priced.
  //
  // The two readers below ask DIFFERENT questions of the columns once this answers yes - "did money
  // arrive" for the seller's badge, "what happened to it" for the money line - which is why they
  // keep their own arms. What they must not do is decide separately WHEN the columns may speak:
  // that decision is the one this row was about, and it now exists here.
  if (String(row.moneyState ?? "") !== "unpaid") return false;
  return columnsArePriceable({ refundUnattributedAt: row.refundUnattributedAt });
};

export const paidForSeller = (row: {
  moneyState: string | null | undefined;
  refundedMinor: number | null | undefined;
  refundSettledMinor: number | null | undefined;
  refundUnattributedAt: Date | string | null | undefined;
}): boolean => {
  const state = String(row.moneyState ?? "");
  if (state === "paid") return true;
  if (state !== "unpaid") return false;
  // Every row that reaches this line has a silent fold, so the state clause of the whole predicate
  // cannot fire here and this reader asks the mark's question alone - through the same predicate the
  // whole one uses, rather than by repeating the field test a third time.
  if (!columnsArePriceable({ refundUnattributedAt: row.refundUnattributedAt })) return false;
  return Math.round(Number(row.refundedMinor ?? 0)) > 0 || Math.round(Number(row.refundSettledMinor ?? 0)) > 0;
};

// The three facts that take a row out of the refund sweep, named once.
//
// reconcileRefundsJob asks the provider about a row every half hour, and its where clause
// carries three guards that skip a row entirely: notAwaitingReconciliation,
// noCaseHoldsTheMoney and chargebackLossAbsentWhere. A row in "unverified" that picks up a
// dispute stamp, a case hold or a chargeback loss stops being asked while it stays
// unverified - and the buyer's page kept telling them "we will try again".
//
// The three guards are columns, and the fold never sees them: `deriveOrderState` reads
// order_events only, the stamp is written as columns, and nothing under apps/ writes
// chargeback_opened, chargeback_won or chargeback_lost. So the state cannot carry this
// fact and the page has to be told it. This module is that telling, in one place, so the
// page and the sweep cannot drift apart.
//
// The field names are data rather than three hand-written clauses because the clause
// builders have to stay byte-identical: changing their bodies would move the where text of
// every guarded write that calls them. tests/unit/refund-sweep-guards.spec.ts walks each
// builder's clause and compares its fields to this list, so a guard whose fields are
// widened, and a fourth guard added to the job, both redden instead of leaving the page
// behind.
export const REFUND_SWEEP_GUARD_FIELDS = {
  /** A dispute on the payment: a person has to look at the row before it moves. */
  disputeStamp: ["needsReconciliationAt"],
  /** A case that owns the order's money, or a frozen payout. */
  caseHold: ["fundsFrozenAt", "openCaseId"],
  /** The bank has already taken the money back, so the provider has answered. */
  chargebackLoss: ["chargebackLostAt", "chargebackLostMinor"],
} as const;

export type RefundSweepStop = keyof typeof REFUND_SWEEP_GUARD_FIELDS;

export type RefundSweepGuardRow = {
  needsReconciliationAt?: unknown;
  fundsFrozenAt?: unknown;
  openCaseId?: unknown;
  chargebackLostAt?: unknown;
  chargebackLostMinor?: unknown;
};

const isSet = (value: unknown): boolean => value !== null && value !== undefined;

/**
 * The guard that stopped the sweep on this row, or null when it will ask again.
 *
 * The loss is checked first because it is the strongest of the three and the only one
 * where the provider has answered: a row carrying both a loss and a stamp is a row whose
 * money the bank has taken, and telling the buyer we could not reach the provider would be
 * false in the worst direction.
 */
export const refundSweepStoppedBy = (
  row: RefundSweepGuardRow | null | undefined,
): RefundSweepStop | null => {
  if (!row) return null;
  // `chargebackLossAbsentWhere` treats a figure at or below zero as no loss, so this arm
  // asks the same question the clause does.
  if (isSet(row.chargebackLostAt) || Number(row.chargebackLostMinor ?? 0) > 0) {
    return "chargebackLoss";
  }
  if (isSet(row.needsReconciliationAt)) return "disputeStamp";
  if (isSet(row.fundsFrozenAt) || isSet(row.openCaseId)) return "caseHold";
  return null;
};

/** Every stop this build knows, for a reader that is handed one as a string. */
export const REFUND_SWEEP_STOPS: readonly RefundSweepStop[] = [
  "chargebackLoss",
  "disputeStamp",
  "caseHold",
];

/**
 * The stop a reader was handed, or null when it names none of them.
 *
 * The buyer's page is given the stop rather than the four columns behind it, so it reads
 * the answer this module computed instead of re-deriving it from a payload.
 */
export const refundSweepStopNamed = (value: string | null | undefined): RefundSweepStop | null =>
  REFUND_SWEEP_STOPS.includes(value as RefundSweepStop) ? (value as RefundSweepStop) : null;

/** Whether the sweep will not ask this row again, for the three guarded facts. */
export const refundSweepWillNotAsk = (row: RefundSweepGuardRow | null | undefined): boolean =>
  refundSweepStoppedBy(row) !== null;

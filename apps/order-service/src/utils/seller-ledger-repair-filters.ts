// The where clauses the seller-ledger repair pass selects with.
//
// Kept as pure functions, in their own module, for the reason
// packages/libs/mongo/unset.ts gives: a wrong filter shape on an optional column does
// not throw, it matches no rows and the feature silently does nothing. `refundStatus`
// is one of those columns - checkout writes orders without it - so the selection goes
// through unset() rather than spelling the absence by hand, and
// tests/unit/optional-column-filters.spec.ts asserts the clause it builds.
//
// The first version of this selection negated the reservation states instead:
// `NOT: { refundStatus: { in: [...] } }`. Measured on a real mongod against a fresh
// order carrying `refundedMinor: 10000` and no `refundStatus` key, that matched 0 rows,
// and so did `{ refundStatus: { notIn: [...] } }` and `{ refundStatus: null }`. Only
// `{ refundStatus: { isSet: false } }` matched. An absent status is exactly the settled
// partial-refund population this arm exists for: a partial refund leaves the order's
// status where it was, and on an order that never carried one that is no field at all.
// The arm-two population fell from 60 to 44 with the negated form, and a partial refund
// that had been repaired at 82cc1083 stopped being repaired.
import { unset } from "@packages/libs/mongo/unset";
import { COD_METHOD_LABELS } from "@packages/utils/payment-method";
import { LEDGER_DIRECTION, RESERVATION_REFUND_STATES, SELLER_ENTRY } from "@packages/utils/seller-ledger";


/**
 * The orders the reversal arm reads.
 *
 * Either the status says the refund happened - a full refund, where `refundedMinor`
 * can still be null because the whole order went back - or the refunded total is above
 * zero and the order is not sitting in a reservation state. The second arm is the
 * partial refund, and it has to keep an order whose `refundStatus` was never written,
 * so the absence comes from unset() and not from a negation.
 */
export const sellerLedgerReversalWhere = () => ({
  isDeleted: false,
  OR: [
    { refundStatus: "refunded" },
    {
      refundedMinor: { gt: 0 },
      OR: [
        { refundStatus: { notIn: [...RESERVATION_REFUND_STATES] } },
        ...unset("refundStatus").OR,
      ],
    },
  ],
});

/**
 * The chargeback debits the credit arm re-derives from.
 *
 * A chargeback is debited when the bank opens the dispute and credited when it is won, and
 * nothing else re-derives that credit: the other arms of this pass are earnings and refund
 * reversals. The debit row is the evidence that the bank took this order's money, and its
 * idempotency key carries the dispute id, which is what makes the credit derivable without
 * reading the dispute collection at all.
 *
 * Selected from the ledger side for the reason the cash arm is selected from the order side
 * inverted: the set of orders a bank has charged back is not a population this pass can
 * afford to walk, and the set of chargeback debits is small by nature.
 */
export const sellerLedgerChargebackDebitWhere = () => ({
  entryType: SELLER_ENTRY.chargeback,
  direction: LEDGER_DIRECTION.debit,
  // A row with no orderId is not a row this arm can read: it hands row.orderId to
  // orders.findUnique, which throws "Argument `id` must not be null" and counts an error per
  // row per pass. The ledger legitimately holds rows with no order (the withdrawal entries have
  // none), so the filter keeps them out of the arm and the pass counts them separately - the
  // count is the report, and silence is what would let the population grow unwatched.
  orderId: { not: null },
});

/**
 * How long the pass waits after an order last moved before an earning arm touches it.
 *
 * One schedule interval, which is the cadence the pass runs at. A live writer writes the
 * order and then calls the ledger, and an order whose `updatedAt` is newer than this may
 * be sitting in exactly that gap: the record says the money moved, the row is not written
 * yet, and a sweep that arrives between the two is racing the writer rather than repairing
 * after it. The ledger's keys make the race harmless to the money - the second write is a
 * no-op - but the pass would report a repair it did not make, and would re-read the same
 * order on every run for as long as the writer stayed down. Skipping the recent touch
 * costs one interval of latency on a repair nothing else is competing for.
 */
/**
 * How long after delivery a cash order with no recorded remittance is stranded rather than
 * merely early. The same seven days the receipt sweep auto-confirms at: past it, the sweep
 * would have moved the order to Paid, so an order still Pending past it is one the cash gate
 * is holding.
 */
export const STRANDED_CASH_AFTER_DAYS = 7;

export const REPAIR_SETTLE_MS = 30 * 60 * 1000;

/** The oldest delivery the card arm still re-derives. */
export const CARD_EARNING_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The newest `updatedAt` an earning arm will touch: anything later is still moving. */
export const repairSettleCutoff = (now: Date = new Date()): Date =>
  new Date(now.getTime() - REPAIR_SETTLE_MS);

/**
 * The oldest delivery a card arm reads, for a window the caller names.
 *
 * The window is a parameter rather than a constant read here, because one caller reaches past
 * it on purpose: the targeted repair for a single order whose fee never landed asks for that
 * order by id at whatever age it is, and it must not do that by duplicating the derivation.
 * The sweep passes CARD_EARNING_WINDOW_DAYS and nothing else passes it implicitly, so the
 * sweep's narrowness stays visible at the call site that depends on it.
 */
export const cardEarningWindowStart = (
  now: Date = new Date(),
  days: number = CARD_EARNING_WINDOW_DAYS,
): Date => new Date(now.getTime() - days * DAY_MS);

/**
 * The cash arm's selection: a remitted order, whatever its age, that nothing has touched
 * for one interval.
 *
 * The remittance is the evidence that the money is the seller's, and nothing else will
 * ever write that row - the route writes it once, at the claim - so this arm has no outer
 * bound on purpose. An old hole here is still a hole, and a cap would only stop the pass
 * from repairing it.
 */
export const sellerLedgerCashEarningWhere = (now: Date = new Date()) => ({
  isDeleted: false,
  // Both halves, because `isSet` alone matches a stored null on this client: a row whose
  // remittance was cleared rather than written is not money the seller was paid, and the two
  // clauses below in this file already write it this way.
  cashRemittedAt: { isSet: true, not: null },
  updatedAt: { lte: repairSettleCutoff(now) },
});

/**
 * The card arm's selection: a delivered card order from the last 30 days that nothing has
 * touched for one interval.
 *
 * `fundsHeldBy: "platform"` is the condition the writer itself uses for a card order. A
 * destination charge paid the seller directly, and it never had an earning to write.
 *
 * The delivery date is the bound rather than the order's age: a card order earns on the
 * delivery transition, so a delivery older than the window is a hole the sweep can no
 * longer tell apart from an order the platform never owed. An order with no delivery date
 * is out of scope here and cannot earn anyway - `releaseAtOf` refuses a row it cannot date
 * - so the window does not need a second arm for the undated ones.
 */
export const sellerLedgerCardEarningWhere = (
  now: Date = new Date(),
  days: number = CARD_EARNING_WINDOW_DAYS,
) => ({
  isDeleted: false,
  status: "Paid",
  deliveryStatus: "Delivered",
  fundsHeldBy: "platform",
  deliveredAt: { gte: cardEarningWindowStart(now, days) },
  updatedAt: { lte: repairSettleCutoff(now) },
  // The same reservation states the reversal arm excludes, excluded here for the opposite
  // reason: a reserved refund is neither a hold nor a debit. `heldMinorForShop` holds only
  // orders with `fundsFrozenAt` set and `availableMinor` has no refund term at all, so an
  // order sitting in `manual_pending`, `pending` or `manual` would be credited by this arm
  // and the seller could withdraw the share the platform is about to refund. The writer
  // does not refuse it - that is the point of the exclusion rather than a `refundSettled`
  // flag on the call. Once the reservation settles the order reads `refunded`, this filter
  // selects it again, and the reversal arm finds nothing owed.
  OR: [
    { refundStatus: { notIn: [...RESERVATION_REFUND_STATES] } },
    ...unset("refundStatus").OR,
  ],
});

/**
 * Rows whose direction is present and is neither value.
 *
 * The warning first, because this is the one selection in this file where the trap is the
 * feature. On this client `{ field: { notIn: [...] } }` does not match a row whose field is
 * absent (packages/libs/mongo/unset.ts records the measurement), and for every other
 * selection here that was the bug: a filter that matched nothing on the rows it was meant
 * to find. Here it is what keeps the arm off the rows written before the column existed,
 * whose absent direction the balance already reads as a credit. Do NOT add an `unset()`
 * arm to this one, and do not spell the absence by hand: those rows are legitimate and this
 * arm must not report them.
 *
 * The writer refuses to create a third value, so a row this selects was written outside
 * this service or before the check. It is reported, never rewritten: the balance reads it
 * as a credit the seller can withdraw while the order totals read it as no reversal, and
 * which of those a given row is meant to be is a decision about money, not a repair.
 *
 * This arm cannot target a null row: `isSet` is refused on a required field. Whether
 * `notIn` happens to select one is not measured, and no writer in this tree can produce
 * one - the funnel guard refuses anything but the constant, a create carrying a null
 * literal would fail the write-site scan, and nothing updates the column at all.
 */
/**
 * The orders the receipt sweep's auto-confirm now holds and nothing else moves.
 *
 * The population is the sweep's own (receiptSweepWhere in receipt-reminder-filters.ts: cash on
 * delivery, still pending, delivered, no dispute), plus the three things that make an order held
 * rather than merely early: the cash was never recorded, the reminder was sent, and the order is
 * past the confirm window.
 *
 * Age alone never fired the confirm and does not hold anything. The confirm arm needs the age AND
 * an attempt or a sent stamp AND the cash; with the cash missing, an order that was never reminded
 * falls through to the reminder arm and is asked (`!reminded && age >= 5 days`), so it is being
 * worked on rather than held. The sent stamp is the condition that makes the difference: once it
 * is set the reminder arm is closed to the order and the confirm arm refuses it, which is exactly
 * the state this arm exists to report.
 *
 * The literal payment method is the sweep's literal on purpose: if the two drift, this arm reports
 * a population the hold does not create, or misses one it does.
 */
export const sellerLedgerStrandedCashWhere = (now: Date = new Date()) => ({
  paymentMethod: { in: [...COD_METHOD_LABELS] },
  status: "Pending",
  deliveryStatus: "Delivered",
  deliveredAt: { lte: new Date(now.getTime() - STRANDED_CASH_AFTER_DAYS * 24 * 60 * 60 * 1000) },
  AND: [
    unset("cashRemittedAt"),
    unset("deliveryDisputedAt"),
    // `isSet` alone matches an explicit null as well as a date on Mongo, and a row stored with
    // an explicit null is one the sweep is still reminding - so both halves, the way
    // dispute-stamp-sweep.ts:115 and case-sweep.job.ts:120 write it.
    { deliveryConfirmReminderSentAt: { isSet: true, not: null } },
  ],
});

export const sellerLedgerUnknownDirectionWhere = () => ({
  direction: { notIn: [LEDGER_DIRECTION.credit, LEDGER_DIRECTION.debit] },
});

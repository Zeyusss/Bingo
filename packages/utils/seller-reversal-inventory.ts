/**
 * The seller-reversal inventory: which orders owe the seller's wallet a reversal it never got.
 *
 * WHY THIS EXISTS
 * The withdrawal gate needs zero unresolved missing seller reversals before WITHDRAWALS_OPEN
 * flips, read from the data rather than from the repair sweep's own report - the sweep is what
 * would have missed them. This module is the read-only answer; `scripts/seller-reversal-inventory.ts`
 * is the CLI that feeds it two collections.
 *
 * IT IS A SUPERSET DETECTOR, AND THE COUNT IS AN UPPER BOUND
 * It does not re-derive the seller's keep, so a legitimate reversal that leaves the platform fee
 * with the seller reads here as missing. The repair pass's exact test is
 * `credited - reversed - stillOwed > 0`, and `stillOwed` needs the fee math, which is the open
 * decision on todo-01MAQ07NF3G944JST4RVVP3A35. Until that is settled this over-counts by design:
 * a non-zero result means "look here", not "this much money is owed".
 *
 * THE POPULATION (three shapes)
 *   1. full-refund-status      refundStatus === "refunded".
 *   2. partial-refund          refundedMinor > 0 and the status is absent or not a reservation
 *                              state. A partial refund never sets the order's status, and on an
 *                              order that never carried one the field is absent - not null - so
 *                              callers must keep an absent status distinguishable from a value.
 *   3. reservation-with-settled the status IS a reservation state and refundSettledMinor > 0. The
 *                              repair pass's own selection excludes the reservation states; this
 *                              row puts the ones whose settled money is positive back in scope,
 *                              because money that moved needs a reversal whatever the status says.
 *
 * THE MISSING TEST
 *   An order in the population whose ledger holds an earning row (nothing was credited, so nothing
 *   can be reversed) and whose expected return exceeds the reversal debits recorded against it.
 *
 * UNIT BOUNDARY
 *   `orders.total` is stored in MAJOR units - an 80.00 EGP order stores 80 - while every ledger
 *   amount is in MINOR units (8000). The two are never compared without crossing that boundary; a
 *   first version compared them directly and reported 80 where the answer was 8000.
 */

/**
 * The refund states that mean a reservation is standing, not a movement that has to be reversed.
 *
 * A local name for `REFUND_STATES_NOT_MONEY_BACK`, which is the canonical status list minus the
 * states whose own sentence says the money came back. It is deliberately not `seller-ledger.ts`'s
 * `RESERVATION_REFUND_STATES`: that set answers "which states hold money against the seller" and
 * has four members, and the two questions are different.
 */
// Read from `refund-status.ts` rather than retyped here. This file carried its own six strings
// until the review of this cut: the canonical list has eight, and the two it left out were
// `refunded` and `disputed` - the second written by the chargeback path and kept for good on a lost
// chargeback, so a disputed order with a refunded commitment was priced as a partial refund. A
// second copy of a list is a copy that drifts, and this is the one a count is trusted from.
import {
  REFUND_STATES_NOT_MONEY_BACK as RESERVATION_REFUND_STATES,
  SELLER_LEDGER_ENTRY_NAMES,
} from "./refund-status-list";

export type InventoryOrder = {
  _id: unknown;
  orderNumber?: string | null;
  shopId?: unknown;
  total?: number | null;
  refundStatus?: string | null;
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
};

export type InventoryLedgerRow = {
  orderId?: unknown;
  entryType?: string | null;
  direction?: string | null;
  amountMinor?: number | null;
};

export type InventoryShape = "full-refund-status" | "partial-refund" | "reservation-with-settled-money";

export type InventoryRow = {
  orderNumber: string | null;
  orderId: string;
  shopId: string | null;
  shape: InventoryShape;
  refundStatus: string | null;
  totalMajor: number | null;
  refundedMinor: number;
  refundSettledMinor: number | null;
  creditedMinor: number;
  reversedMinor: number;
  earningRows: number;
  reversalRows: number;
  missingMinor: number;
  hasEarning: boolean;
};

export type InventoryResult = {
  ordersScanned: number;
  ledgerRows: number;
  population: number;
  missingReversalCount: number;
  /** Rows in the population the ledger never credited, so no reversal could ever be owed. */
  populationWithoutEarning: number;
  missingByShape: Partial<Record<InventoryShape, number>>;
  /** One row per shape, the identifiers a reader needs to find it again. */
  examples: InventoryRow[];
  rows: InventoryRow[];
};

const minorOf = (value: unknown): number => Math.max(0, Math.round(Number(value ?? 0)) || 0);

/**
 * The whole inventory, from the two collections and nothing else.
 *
 * Pure on purpose: the self-test drives it with fixtures, and the CLI is the only part that talks
 * to a database.
 */
export const sellerReversalInventoryOf = (input: {
  orders: InventoryOrder[];
  ledgerRows: InventoryLedgerRow[];
}): InventoryResult => {
  const byOrder = new Map<string, { credited: number; reversed: number; earningRows: number; reversalRows: number }>();
  for (const row of input.ledgerRows) {
    // Withdrawal rows carry no order: they are not this question.
    if (row?.orderId === null || row?.orderId === undefined || row.orderId === "") continue;
    const key = String(row.orderId);
    const current = byOrder.get(key) ?? { credited: 0, reversed: 0, earningRows: 0, reversalRows: 0 };
    const amount = minorOf(row.amountMinor);
    if (row.entryType === SELLER_LEDGER_ENTRY_NAMES.earning && row.direction === "credit") {
      current.credited += amount;
      current.earningRows += 1;
    }
    if (row.entryType === SELLER_LEDGER_ENTRY_NAMES.reversal && row.direction === "debit") {
      current.reversed += amount;
      current.reversalRows += 1;
    }
    byOrder.set(key, current);
  }

  const rows: InventoryRow[] = [];
  for (const order of input.orders) {
    const orderId = String(order._id);
    const refundStatus = order.refundStatus ?? null;
    const refundedMinor = minorOf(order.refundedMinor);
    const settledMinor = minorOf(order.refundSettledMinor);
    const isReservation = refundStatus !== null && RESERVATION_REFUND_STATES.includes(refundStatus);

    let shape: InventoryShape | null = null;
    if (refundStatus === "refunded") shape = "full-refund-status";
    else if (refundedMinor > 0 && !isReservation) shape = "partial-refund";
    else if (isReservation && settledMinor > 0) shape = "reservation-with-settled-money";
    if (!shape) continue;

    const ledger = byOrder.get(orderId) ?? { credited: 0, reversed: 0, earningRows: 0, reversalRows: 0 };
    // Major -> minor, deliberately and visibly.
    // What should have come back, per shape: the whole order on a full refund, the refunded
    // commitment on a partial one, and - on a reservation row - only the money that actually
    // moved, because a reservation's unspent part was never returned to anybody.
    const expectedBackMinor =
      shape === "full-refund-status"
        ? Math.round(Number(order.total ?? 0) * 100)
        : shape === "reservation-with-settled-money"
          ? settledMinor
          : refundedMinor;
    const missingMinor = Math.max(0, Math.min(expectedBackMinor, ledger.credited) - ledger.reversed);
    rows.push({
      orderNumber: order.orderNumber ?? null,
      orderId,
      shopId: order.shopId === null || order.shopId === undefined ? null : String(order.shopId),
      shape,
      refundStatus,
      totalMajor: order.total ?? null,
      refundedMinor,
      refundSettledMinor: order.refundSettledMinor ?? null,
      creditedMinor: ledger.credited,
      reversedMinor: ledger.reversed,
      earningRows: ledger.earningRows,
      reversalRows: ledger.reversalRows,
      missingMinor,
      hasEarning: ledger.earningRows > 0,
    });
  }

  const missing = rows.filter((row) => row.hasEarning && row.missingMinor > 0);
  const missingByShape: Partial<Record<InventoryShape, number>> = {};
  for (const row of missing) missingByShape[row.shape] = (missingByShape[row.shape] ?? 0) + 1;

  return {
    ordersScanned: input.orders.length,
    ledgerRows: input.ledgerRows.length,
    population: rows.length,
    missingReversalCount: missing.length,
    populationWithoutEarning: rows.filter((row) => row.earningRows === 0).length,
    missingByShape,
    examples: (Object.keys(missingByShape) as InventoryShape[]).map(
      (shape) => missing.find((row) => row.shape === shape) as InventoryRow,
    ),
    rows,
  };
};

/**
 * The sentence the CLI prints when the population is empty.
 *
 * It is part of the answer, not a nicety: a zero over a database with nothing in it says nothing
 * about the ledger, and a reader who takes it as a pass is the failure this gate exists to avoid.
 */
export const EMPTY_POPULATION_NOTE =
  "NOTE: the population is empty, so a zero here says nothing about the ledger.";

/** The sentence the CLI prints when it counted anything at all, because the count is an upper bound. */
export const SUPERSET_NOTE =
  "NOTE: this detector is a superset - it does not subtract the seller's keep, so a non-zero count is an upper bound.";

/**
 * The sentence the CLI prints when a zero rests on a ledger that holds no earning row for anything
 * in the population.
 *
 * This is not the empty-population case and it is the one that nearly shipped as a bare zero: with
 * no earning rows every row prices `min(expected, 0) - 0`, so the count is zero whatever the orders
 * say. An empty population is visible in the numbers above it; an empty ledger is not.
 */
export const NO_EARNING_ROWS_NOTE =
  "NOTE: nothing in the population has an earning row in the ledger, so every row priced zero - this zero says nothing about the orders, only that the ledger could not pay for them.";

/**
 * The notes the CLI prints, decided here rather than at the print site so a case can drive them.
 *
 * A zero always arrives with the reason it is zero: an empty population, or a population nothing in
 * the ledger ever credited. A non-zero count arrives with the superset caveat.
 */
export const inventoryNotes = (result: InventoryResult): string[] => {
  const notes: string[] = [];
  if (result.population === 0) notes.push(EMPTY_POPULATION_NOTE);
  else if (result.missingReversalCount === 0 && result.rows.every((row) => row.earningRows === 0)) {
    notes.push(NO_EARNING_ROWS_NOTE);
  }
  if (result.missingReversalCount > 0) notes.push(SUPERSET_NOTE);
  return notes;
};

/**
 * The code the CLI exits with: 1 when the count is non-zero, 0 otherwise.
 *
 * It lives here, beside the notes, so both arms of the CLI answer with one rule and a case can pin
 * it. Set inside an arm instead, the exit code answers a defect database with exit 0 - a
 * machine-readable success over a count of one, which is the shape of gate this whole cut exists to
 * close.
 */
export const inventoryExitCode = (result: InventoryResult): number =>
  result.missingReversalCount > 0 ? 1 : 0;

/**
 * The whole answer, built once per run and read by both arms of the CLI: the numbers, the database
 * they came from, and the notes that say why a zero is zero.
 *
 * The notes and the values have one source: one `inventoryNotes` call per run, one copy of each
 * sentence, and the object spread rather than rebuilt. The text arm's FIELD LIST is its own - it
 * prints the fields it names, while `--json` prints the whole object - so a field added to
 * `InventoryResult` reaches `--json` and does not reach the text output until someone adds it here.
 * That is the one place the two arms can drift, and it is a field list to keep in step, not a
 * rendering.
 */
export const inventoryReport = (database: string, result: InventoryResult) => ({
  database,
  ...result,
  notes: inventoryNotes(result),
});

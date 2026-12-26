/**
 * The seller-reversal inventory's own test.
 *
 * The gate this feeds closes on a count, so the two things that make a count readable are what
 * these cases pin: each of the three shapes is found at all, and a zero over an empty population
 * arrives with the sentence that says the population was empty. A detector nobody exercised
 * returns zero for the same reason a clean ledger does.
 */
import { SELLER_ENTRY } from "@packages/utils/seller-ledger";
import { SELLER_LEDGER_ENTRY_NAMES } from "@packages/utils/refund-status-list";
import {
  EMPTY_POPULATION_NOTE,
  NO_EARNING_ROWS_NOTE,
  SUPERSET_NOTE,
  inventoryExitCode,
  inventoryNotes,
  inventoryReport,
  sellerReversalInventoryOf,
  type InventoryLedgerRow,
  type InventoryOrder,
} from "@packages/utils/seller-reversal-inventory";

const order = (over: Partial<InventoryOrder> & { _id: string }): InventoryOrder => ({
  total: 0,
  refundStatus: null,
  refundedMinor: null,
  refundSettledMinor: null,
  orderNumber: over._id,
  ...over,
});

// Built from the same names the reader compares against, so a fixture cannot agree with a reader
// that has drifted from the writer. One case below builds its row from `SELLER_ENTRY` directly, so
// the two sides are tied to production rather than to each other.
const earning = (orderId: string, amountMinor: number): InventoryLedgerRow => ({
  orderId,
  entryType: SELLER_LEDGER_ENTRY_NAMES.earning,
  direction: "credit",
  amountMinor,
});

describe("sellerReversalInventoryOf", () => {
  it("finds a full refund whose wallet holds the earning and no reversal, at the order's own total", () => {
    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "a", refundStatus: "refunded", total: 80 })],
      ledgerRows: [earning("a", 8000)],
    });
    expect(result.missingReversalCount).toBe(1);
    expect(result.missingByShape).toEqual({ "full-refund-status": 1 });
    // 80 major units is 8000 minor: the boundary the first version got wrong.
    expect(result.rows[0].missingMinor).toBe(8000);
  });

  it("finds a partial refund whose status was never written", () => {
    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "b", refundStatus: null, refundedMinor: 20000, total: 640 })],
      ledgerRows: [earning("b", 64000)],
    });
    expect(result.missingByShape).toEqual({ "partial-refund": 1 });
    expect(result.rows[0].missingMinor).toBe(20000);
  });

  it("puts a reservation row with settled money back in scope, which the repair selection excludes", () => {
    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "c", refundStatus: "manual_pending", refundedMinor: 50000, refundSettledMinor: 10000 })],
      ledgerRows: [earning("c", 45000)],
    });
    expect(result.missingByShape).toEqual({ "reservation-with-settled-money": 1 });
    expect(result.rows[0].missingMinor).toBe(10000);
  });

  it("does not count an order the wallet never credited: nothing was credited, so nothing can be reversed", () => {
    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "d", refundStatus: "refunded", total: 80 })],
      ledgerRows: [],
    });
    expect(result.population).toBe(1);
    expect(result.missingReversalCount).toBe(0);
  });

  it("counts only what the reversals do not cover", () => {
    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "e", refundStatus: "refunded", total: 500 })],
      ledgerRows: [
        earning("e", 50000),
        { orderId: "e", entryType: SELLER_LEDGER_ENTRY_NAMES.reversal, direction: "debit", amountMinor: 20000 },
      ],
    });
    expect(result.missingReversalCount).toBe(1);
    expect(result.rows[0].missingMinor).toBe(30000);
  });


  it("treats a disputed order as a reservation row, because the canonical list is imported", () => {
    // This file used to carry its own six strings and `disputed` was not among them, so a disputed
    // order with a refunded commitment was priced as a partial refund at the commitment. The set is
    // read from `refund-status.ts` now, and this case is what notices if that import is replaced by
    // a copy again.
    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "d", refundStatus: "disputed", refundedMinor: 50000, refundSettledMinor: 10000 })],
      ledgerRows: [earning("d", 45000)],
    });
    expect(result.missingByShape).toEqual({ "reservation-with-settled-money": 1 });
    expect(result.rows[0].missingMinor).toBe(10000);
  });

  it("does not treat manual_settled as a reservation row, because its sentence says the money is back", () => {
    // The subtraction from the canonical list drops the money-back states, and this is the one a
    // reader would expect to see in a reservation list. It is out on purpose: the status says the
    // money came back, so an order carrying it is not a refund waiting to be reversed.
    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "e", refundStatus: "manual_settled", refundedMinor: 50000, refundSettledMinor: 50000 })],
      ledgerRows: [earning("e", 45000)],
    });
    expect(result.missingByShape).toEqual({ "partial-refund": 1 });
    // Priced at the commitment, then capped by what the ledger credited: 50000 asked for, 45000
    // available, so 45000 is the number a person would chase.
    expect(result.rows[0].missingMinor).toBe(45000);
  });

  it("says a zero rests on a ledger with no earning row, and counts the rows it could not price", () => {
    // The case that nearly shipped as a bare zero: the population is not empty, the ledger is, so
    // every row prices `min(expected, 0) - 0` and the count is zero whatever the orders say.
    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "f", refundStatus: "refunded", total: 80 })],
      ledgerRows: [],
    });
    expect(result.population).toBe(1);
    expect(result.missingReversalCount).toBe(0);
    expect(result.populationWithoutEarning).toBe(1);
    expect(inventoryNotes(result)).toEqual([NO_EARNING_ROWS_NOTE]);
  });

  it("prints no note when the population was priced and nothing is missing", () => {
    // The control: a population whose rows the ledger did credit, all reversed, is a real zero and
    // must not carry either sentence - otherwise the note becomes noise a reader learns to skip.
    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "g", refundStatus: "refunded", total: 80 })],
      ledgerRows: [
        earning("g", 8000),
        { orderId: "g", entryType: SELLER_LEDGER_ENTRY_NAMES.reversal, direction: "debit", amountMinor: 8000 } as InventoryLedgerRow,
      ],
    });
    expect(result.population).toBe(1);
    expect(result.populationWithoutEarning).toBe(0);
    expect(result.missingReversalCount).toBe(0);
    expect(inventoryNotes(result)).toEqual([]);
  });


  it("reads the entry names the ledger writers use, from SELLER_ENTRY itself", () => {
    // The defect this closes: the reader compared `entryType` against "earning" and "reversal",
    // which are the KEYS of SELLER_ENTRY, not its values - so on a real database, where every row
    // carries "sale_earning" or "sale_reversal", the count was zero and the note blamed the ledger.
    // The fixtures agreed with the reader because they used the same invented words.
    //
    // This case builds its ledger row from `SELLER_ENTRY.earning` and asserts the count, so it reds
    // if either the leaf's copy or the reader drifts from the writer.
    expect(SELLER_LEDGER_ENTRY_NAMES.earning).toBe(SELLER_ENTRY.earning);
    expect(SELLER_LEDGER_ENTRY_NAMES.reversal).toBe(SELLER_ENTRY.reversal);

    const result = sellerReversalInventoryOf({
      orders: [order({ _id: "h", refundStatus: "refunded", total: 100 })],
      ledgerRows: [
        { orderId: "h", entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 10000 } as InventoryLedgerRow,
      ],
    });
    expect(result.population).toBe(1);
    expect(result.missingReversalCount).toBe(1);
    expect(result.rows[0].missingMinor).toBe(10000);
  });

  it("reports an empty population as empty, with the sentence that says a zero here is not a pass", () => {
    const result = sellerReversalInventoryOf({ orders: [], ledgerRows: [] });
    expect(result.population).toBe(0);
    expect(result.missingReversalCount).toBe(0);
    expect(EMPTY_POPULATION_NOTE).toMatch(/population is empty/);
    expect(SUPERSET_NOTE).toMatch(/upper bound/);
  });

  it("gives one example per shape, carrying the identifiers a reader needs to find it again", () => {
    const result = sellerReversalInventoryOf({
      orders: [
        order({ _id: "f1", orderNumber: "ORD-1", shopId: "shop-1", refundStatus: "refunded", total: 80 }),
        order({ _id: "f2", orderNumber: "ORD-2", shopId: "shop-2", refundedMinor: 20000, total: 640 }),
      ],
      ledgerRows: [earning("f1", 8000), earning("f2", 64000)],
    });
    expect(result.examples).toHaveLength(2);
    for (const example of result.examples) {
      expect(example.orderId).toBeTruthy();
      expect(example.orderNumber).toBeTruthy();
      expect(example.shopId).toBeTruthy();
      expect(example.missingMinor).toBeGreaterThan(0);
    }
  });

  it("exits 1 on a non-zero count and 0 on a real zero, for whichever arm ran", () => {
    // The defect this closes: the exit code was set inside the text arm only, so `--json` answered a
    // database holding a missing reversal with exit 0 - a machine-readable success over a defect,
    // which is the shape of gate this cut exists to close, one arm over.
    const defect = sellerReversalInventoryOf({
      orders: [order({ _id: "i", refundStatus: "refunded", total: 100 })],
      ledgerRows: [earning("i", 10000)],
    });
    expect(defect.missingReversalCount).toBe(1);
    expect(inventoryExitCode(defect)).toBe(1);

    const clean = sellerReversalInventoryOf({
      orders: [order({ _id: "j", refundStatus: "refunded", total: 100 })],
      ledgerRows: [
        earning("j", 10000),
        { orderId: "j", entryType: SELLER_LEDGER_ENTRY_NAMES.reversal, direction: "debit", amountMinor: 10000 } as InventoryLedgerRow,
      ],
    });
    expect(clean.missingReversalCount).toBe(0);
    expect(inventoryExitCode(clean)).toBe(0);
  });

  it("carries the notes in the --json object, from the same call the text arm prints", () => {
    // The JSON arm printed the number with no notes at all, so the reason a zero is zero never
    // reached a script - and a script is the reader most likely to believe a bare number. The report
    // is built once and both arms read it: the text arm prints `report.notes`, the JSON arm prints
    // the object, so one `inventoryNotes` call feeds both.
    const defect = sellerReversalInventoryOf({
      orders: [order({ _id: "k", refundStatus: "refunded", total: 100 })],
      ledgerRows: [earning("k", 10000)],
    });
    const report = inventoryReport("bingo", defect);
    expect(report.database).toBe("bingo");
    expect(report.missingReversalCount).toBe(1);
    expect(report.notes).toEqual(inventoryNotes(defect));
    expect(report.notes).toEqual([SUPERSET_NOTE]);

    const empty = sellerReversalInventoryOf({ orders: [], ledgerRows: [] });
    expect(inventoryReport("bingo", empty).notes).toEqual([EMPTY_POPULATION_NOTE]);
  });
});

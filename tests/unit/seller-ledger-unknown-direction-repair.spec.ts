// The repair pass's fifth arm: ledger rows whose direction is neither "credit" nor
// "debit", reported and never rewritten.
//
// The writer refuses to create a third value, so a row this selects came from outside this
// service or from before that check. It matters because the two readers disagree about it:
// the balance reads anything that is not "debit" as a credit the seller can withdraw, and
// the order totals read an exact "debit", so the same row is money out to one reader and
// no reversal at all to the other. The pass reports it and leaves it alone, because which
// of the two meanings a row has is a decision about money that a person makes.
//
// The pass is driven rather than the filter alone: a filter nobody calls is a promise, and
// this file is the proof the arm runs, counts what it finds, names the row, and writes
// nothing.
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ORDER_LEDGER_SELECT: {},
  syncSellerLedgerForOrder: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-repair-filters", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-repair-filters");
  return {
    ...actual,
    // A spy that returns a marker of its own, not the function itself. A spy alone proves
    // the arm CALLED the filter; it says nothing about whether the filter's answer reached
    // the query, and an arm that called it and then built its own literal passed all three
    // cases. The marker can only be in the query if the returned object is the one used.
    sellerLedgerUnknownDirectionWhere: jest.fn(() => ({
      ...actual.sellerLedgerUnknownDirectionWhere(),
      ledgerDirectionProbe: "asked-with-the-filter",
    })),
  };
});
jest.mock("@packages/libs/prisma", () => {
  const state: any = { scanRows: [] };
  return {
    __esModule: true,
    default: {
      // No order on any of the three order-side arms, so the only arm with work to do is
      // the ledger-side one this file is about.
      orders: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
      ledger_entries: {
        // The pass counts money rows that carry no orderId once per pass; a fake without this
        // method cannot drive the pass at all.
        count: jest.fn(async () => 0),
        findMany: jest.fn(async (args: any) => {
          if (args?.where?.entryType) return [];
          if (args?.where?.direction) return state.scanRows;
          return [];
        }),
      },
    },
  };
});

import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";
import { repairSellerLedger } from "../../apps/order-service/src/jobs/seller-ledger-repair.job";
import { sellerLedgerUnknownDirectionWhere } from "../../apps/order-service/src/utils/seller-ledger-repair-filters";

const db = prisma as any;
const logger = createLogger("test") as any;

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.ledger_entries.findMany.mockImplementation(async (args: any) => {
    if (args?.where?.entryType) return [];
    if (args?.where?.direction) return db.__scanRows ?? [];
    return [];
  });
});

it("reports a row whose direction is neither value, and names it", async () => {
  db.__scanRows = [{ id: "row-1", orderId: "order-1", direction: "Debit" }];
  const result = await repairSellerLedger();
  expect(result.unknownDirectionRows).toBe(1);
  expect(logger.error).toHaveBeenCalledWith(
    expect.stringContaining('row row-1 on order order-1 has direction "Debit"'),
  );
  // Reported, not repaired: no row is written and the writer is never asked to write one.
  expect(syncSellerLedgerForOrder).not.toHaveBeenCalled();
});

it("asks with the shared filter rather than a literal of its own", async () => {
  db.__scanRows = [
    { id: "row-1", orderId: "order-1", direction: "Debit" },
    { id: "row-2", orderId: "order-2", direction: "" },
  ];
  const result = await repairSellerLedger();
  expect(sellerLedgerUnknownDirectionWhere).toHaveBeenCalled();
  // The marker, not the clause: the clause alone is deep-equal to a hand-written copy, so
  // it passes whether or not the filter's answer is the one the query carries.
  expect(db.ledger_entries.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ ledgerDirectionProbe: "asked-with-the-filter" }),
    }),
  );
  expect(db.ledger_entries.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        direction: { notIn: ["credit", "debit"] },
      }),
    }),
  );
  expect(result.unknownDirectionRows).toBe(2);
});

it("says nothing and counts nothing when every row carries one of the two values", async () => {
  db.__scanRows = [];
  const result = await repairSellerLedger();
  expect(result.unknownDirectionRows).toBe(0);
  expect(logger.error).not.toHaveBeenCalled();
});

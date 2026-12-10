// The repair pass's sixth arm: a chargeback credit that was never written, or was written
// and lost, re-derived from the debit row's own dispute id.
//
// The debit lands when the bank opens the dispute and the credit when it is won, and
// nothing else re-derives that credit - the pass's other arms are earnings and refund
// reversals - so a lost write leaves the seller short until the order's next transition or
// a person notices. This file is the proof the arm runs: it drives the pass, seeds the
// debit the way the ledger holds one, and asserts the writer was asked for exactly the
// credit the debit's key names.
//
// The pass is driven rather than the filter alone, for the reason the fifth arm's file
// gives: a filter nobody calls is a promise. The writer is the real one's stand-in - the
// box this runs on has no mongod - so "the credit row exists" is asserted as "the writer
// reported creating that exact key", which is the same evidence the pass itself counts
// from rather than a total read back.
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ORDER_LEDGER_SELECT: {},
  syncSellerLedgerForOrder: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
}));
jest.mock("@packages/libs/prisma", () => {
  const state: any = { debits: [], existingCredit: null };
  return {
    __esModule: true,
    default: {
      // No order on any of the order-side arms, so the only arm with work to do is the
      // ledger-side one this file is about.
      orders: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
      ledger_entries: {
        findMany: jest.fn(async (args: any) => {
          const where = args?.where ?? {};
          // The chargeback arm is the only one that selects on this entry type with a
          // direction; every other arm answers empty so nothing else runs.
          if (where.entryType === "chargeback_loss" && where.direction === "debit") return state.debits;
          return [];
        }),
        findUnique: jest.fn(async () => state.existingCredit),
      },
      __state: state,
    },
  };
});

import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";
import { repairSellerLedger } from "../../apps/order-service/src/jobs/seller-ledger-repair.job";

const db = prisma as any;
const state = db.__state;
const sync = syncSellerLedgerForOrder as jest.Mock;
const logger = createLogger("test") as any;

beforeEach(() => {
  jest.clearAllMocks();
  state.debits = [];
  state.existingCredit = null;
  db.orders.findMany.mockResolvedValue([]);
  db.orders.findUnique.mockResolvedValue(null);
  sync.mockResolvedValue({ written: [], skipped: "", refusals: [] });
});

it("writes the credit a per-dispute chargeback debit is owed, and counts it", async () => {
  state.debits = [{ id: "row-1", orderId: "order-1", idempotencyKey: "order:order-1:chargeback:dispute-9" }];
  // The writer reports the key it created, which is the evidence this pass counts from.
  sync.mockResolvedValue({ written: ["order:order-1:chargeback:dispute-9:won"], skipped: "", refusals: [] });

  const result = await repairSellerLedger();

  expect(sync).toHaveBeenCalledWith("order-1");
  expect(result.chargebackCreditsWritten).toBe(1);
  expect(result.legacyChargebackDebits).toBe(0);
});

it("does not count a credit the ledger already holds", async () => {
  state.debits = [{ id: "row-1", orderId: "order-1", idempotencyKey: "order:order-1:chargeback:dispute-9" }];
  state.existingCredit = { id: "row-2", idempotencyKey: "order:order-1:chargeback:dispute-9:won" };

  const result = await repairSellerLedger();

  // A redelivery of the credit is not a repair: the row is read before the writer is asked.
  expect(sync).not.toHaveBeenCalled();
  expect(result.chargebackCreditsWritten).toBe(0);
});

it("reports a legacy per-order debit and writes no credit for it", async () => {
  // This case pins the current behaviour on purpose. A key of `order:<id>:chargeback`
  // cannot tell an open chargeback from a won one, so crediting from it would cancel a
  // live chargeback on exactly the path the debit exists for; the arm counts it and says
  // so instead. The skip and this case are deleted together by the change that gives a
  // legacy debit a dispute id it can be judged by, and the count this produces is the
  // size of the population that change has to cover.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback" }];

  const result = await repairSellerLedger();

  expect(sync).not.toHaveBeenCalled();
  expect(result.chargebackCreditsWritten).toBe(0);
  expect(result.legacyChargebackDebits).toBe(1);
  expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("order-2"));
  expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("cannot say whether the dispute was won"));
});

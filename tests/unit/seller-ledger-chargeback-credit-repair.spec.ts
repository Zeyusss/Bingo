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
// A debit keyed per order rather than per dispute is judged by its order's dispute rows:
// `state` is what says whether the chargeback was won, and the legacy credit is one per
// order because the debit it gives back is one per order.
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
// The queue the refusal records on is Redis, and this box has none: the stand-in records what
// the pass asked for, which is the same evidence the arm itself produces.
jest.mock("../../apps/order-service/src/utils/reconciliation-queue", () => ({
  recordReconciliation: jest.fn(async () => ({})),
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ORDER_LEDGER_SELECT: {},
  syncSellerLedgerForOrder: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
}));
jest.mock("@packages/libs/prisma", () => {
  const state: any = { debits: [], disputes: [], credits: [], existingCredit: null };
  return {
    __esModule: true,
    default: {
      // No order on any of the order-side arms, so the only arm with work to do is the
      // ledger-side one this file is about.
      orders: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
      // The dispute rows are what judge a debit keyed per order: `state` is the only field
      // the arm reads, and a won one is the only state that owes the seller a credit.
      chargeback_disputes: { findMany: jest.fn(async () => state.disputes) },
      ledger_entries: {
        // The pass counts money rows that carry no orderId once per pass; a fake without this
        // method cannot drive the pass at all.
        count: jest.fn(async () => 0),
        findMany: jest.fn(async (args: any) => {
          const where = args?.where ?? {};
          // The chargeback arm is the only one that selects on this entry type with a
          // direction; every other arm answers empty so nothing else runs.
          if (where.entryType === "chargeback_loss" && where.direction === "debit") return state.debits;
          // The credit rows the legacy branch reads back after a writer call that wrote
          // nothing: what the wallet already holds against this order's chargebacks.
          if (where.entryType === "chargeback_won" && where.direction === "credit") return state.credits;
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
import { recordReconciliation } from "../../apps/order-service/src/utils/reconciliation-queue";

const db = prisma as any;
const state = db.__state;
const sync = syncSellerLedgerForOrder as jest.Mock;
const logger = createLogger("test") as any;

beforeEach(() => {
  jest.clearAllMocks();
  state.debits = [];
  state.disputes = [];
  state.credits = [];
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

it("credits a legacy per-order debit once its order has a won dispute", async () => {
  // The row cannot say whether its dispute was won, so the arm asks the dispute rows, which
  // can. The credit it writes is the legacy one - one per order, whatever the dispute count -
  // because the debit it gives back is the legacy row.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
  state.disputes = [{ disputeId: "dp_1", state: "won" }];
  sync.mockResolvedValue({ written: ["order:order-2:chargeback:won"], skipped: "", refusals: [] });

  const result = await repairSellerLedger();

  expect(sync).toHaveBeenCalledWith("order-2");
  expect(result.chargebackCreditsWritten).toBe(1);
  expect(result.legacyChargebackDebits).toBe(0);
  expect(logger.warning).not.toHaveBeenCalled();
});

it("writes nothing for a legacy debit whose legacy credit the ledger already holds", async () => {
  // The claim is one per order and the credit row is the guard, not a flag: a redelivery of
  // this pass reads the row and stops before the writer is asked.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
  state.disputes = [{ disputeId: "dp_1", state: "won" }];
  state.existingCredit = { id: "row-4", idempotencyKey: "order:order-2:chargeback:won" };

  const result = await repairSellerLedger();

  expect(sync).not.toHaveBeenCalled();
  expect(result.chargebackCreditsWritten).toBe(0);
  expect(result.legacyChargebackDebits).toBe(0);
});

it("skips a legacy debit whose dispute is still open: no sync, no count, no record", async () => {
  // The debit legitimately stands while a dispute is open - the bank kept part of the money - so
  // there is nothing to repair and nobody to tell. The row is skipped before the sync, not handed
  // to it: the sync is the whole order sync and would plan a sale_reversal it cannot write, which
  // is a person-facing alarm for a row that needs no person. Nothing is lost, because this arm
  // re-derives on every sweep and picks the row up once its dispute reads won.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
  state.disputes = [{ disputeId: "dp_1", state: "open" }];

  const result = await repairSellerLedger();

  expect(sync).not.toHaveBeenCalled();
  expect(result.chargebackCreditsWritten).toBe(0);
  expect(result.legacyChargebackDebits).toBe(0);
  expect(logger.warning).not.toHaveBeenCalled();
  expect(recordReconciliation).not.toHaveBeenCalled();
});

it("skips a legacy debit whose dispute was lost", async () => {
  // The same shape one state further on: the bank kept the money, the wallet took the debit, and
  // nothing is owed back. Counting it would put a row in the only report this pass makes about a
  // population that needs nothing done to it, and calling the sync would queue an alarm.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
  state.disputes = [{ disputeId: "dp_1", state: "lost" }];

  const result = await repairSellerLedger();

  expect(sync).not.toHaveBeenCalled();
  expect(result.legacyChargebackDebits).toBe(0);
});

it("reports a legacy debit with no dispute row at all", async () => {
  // Nothing on the order says the chargeback was won, so there is nothing to derive a credit
  // from and the row is counted for a person rather than guessed at.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
  state.disputes = [];

  const result = await repairSellerLedger();

  expect(sync).not.toHaveBeenCalled();
  expect(result.chargebackCreditsWritten).toBe(0);
  expect(result.legacyChargebackDebits).toBe(1);
  expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("no dispute row"));
});

it("does not count a legacy debit the wallet has already given back under another key", async () => {
  // A person can credit the seller under their own key, and the writer nets that against the
  // debit before planning anything. So the writer writes nothing, the arm does not call it a
  // repair, and it does not report the row as missing a credit either: the money is back.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
  state.disputes = [{ disputeId: "dp_1", state: "won" }];
  sync.mockResolvedValue({ written: [], skipped: "", refusals: [] });
  state.credits = [{ idempotencyKey: "manual:chargeback-credit:order-2", amountMinor: 45000 }];

  const result = await repairSellerLedger();

  expect(sync).toHaveBeenCalledWith("order-2");
  expect(result.chargebackCreditsWritten).toBe(0);
  expect(result.legacyChargebackDebits).toBe(0);
  expect(logger.warning).not.toHaveBeenCalled();
});

it("keeps a legacy debit counted when the writer wrote nothing and the money is not back", async () => {
  // No earning row for the writer to plan against, so its chargeback block is gated out. The
  // row must stay in the counted population, or the only report this pass makes about it
  // goes silent.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
  state.disputes = [{ disputeId: "dp_1", state: "won" }];
  sync.mockResolvedValue({ written: [], skipped: "", refusals: [] });
  state.credits = [];

  const result = await repairSellerLedger();

  expect(sync).toHaveBeenCalledWith("order-2");
  expect(result.chargebackCreditsWritten).toBe(0);
  expect(result.legacyChargebackDebits).toBe(1);
  expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("still not written after the sync"));
});

it("does not treat another dispute's own credit as money back for the legacy debit", async () => {
  // With several won disputes allowed, a per-dispute credit belongs to that dispute's debit.
  // Counting it here would report the legacy debit as covered when nothing gave it back, and
  // the row would leave the population the pass reports.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
  state.disputes = [{ disputeId: "dp_1", state: "won" }, { disputeId: "dp_2", state: "won" }];
  sync.mockResolvedValue({ written: [], skipped: "", refusals: [] });
  state.credits = [{ idempotencyKey: "order:order-2:chargeback:dp_2:won", amountMinor: 45000 }];

  const result = await repairSellerLedger();

  expect(result.chargebackCreditsWritten).toBe(0);
  expect(result.legacyChargebackDebits).toBe(1);
  expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("still not written after the sync"));
});

it("skips a legacy debit whose order carries two disputes, one of them open", async () => {
  // Two disputes on one order are two chargebacks, and a key with no dispute in it cannot say which
  // of them the debit belongs to. While either is not won the bank kept part of the money, so the
  // debit stands and the row is skipped before the sync.
  state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
  state.disputes = [{ disputeId: "dp_1", state: "won" }, { disputeId: "dp_2", state: "open" }];

  const result = await repairSellerLedger();

  expect(sync).not.toHaveBeenCalled();
  expect(result.chargebackCreditsWritten).toBe(0);
  expect(result.legacyChargebackDebits).toBe(0);
  expect(logger.warning).not.toHaveBeenCalled();
});

describe("a withheld legacy chargeback debit reaches a person", () => {
  const record = recordReconciliation as jest.Mock;
  // The only shape that still reaches a person is a legacy debit whose order carries no dispute row:
  // there is no dispute id to derive a credit from, so nothing can be planned and the row needs a
  // backfill or a person. Every other shape is handed to the writer, which decides for itself - so
  // the cases below are the record for that one shape and the absence of a record for the rest.
  it("records the order once, with the reason a person is needed", async () => {
    state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
    state.disputes = [];

    const result = await repairSellerLedger();

    expect(result.legacyChargebackDebits).toBe(1);
    expect(record).toHaveBeenCalledTimes(1);
    const [input] = record.mock.calls[0];
    expect(input).toMatchObject({
      eventId: "seller-ledger-repair:legacy-chargeback:order-2",
      kind: "legacy-chargeback-debit-withheld",
      amountMinor: 45000,
      orderIds: ["order-2"],
    });
    expect(input.reason).toContain("no dispute row");
  });

  it("keys the record on the order, so a second pass refreshes it instead of adding another", async () => {
    state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
    state.disputes = [];

    await repairSellerLedger();
    await repairSellerLedger();

    expect(record).toHaveBeenCalledTimes(2);
    const keys = record.mock.calls.map(([input]) => input.eventId);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe("seller-ledger-repair:legacy-chargeback:order-2");
  });

  it("records nothing for an open or lost dispute, because the row is skipped", async () => {
    // Nothing is owed while a dispute is open or lost, so no person is needed and the sync is not
    // called either - it would queue an alarm for a row that needs nobody.
    state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
    state.disputes = [
      { disputeId: "dp_1", state: "lost" },
      { disputeId: "dp_2", state: "open" },
    ];
    await repairSellerLedger();

    expect(sync).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("records nothing when the dispute was won, because that row is credited instead", async () => {
    state.debits = [{ id: "row-3", orderId: "order-2", idempotencyKey: "order:order-2:chargeback", amountMinor: 45000 }];
    state.disputes = [{ disputeId: "dp_1", state: "won" }];
    sync.mockResolvedValue({ written: ["order:order-2:chargeback:won"], skipped: "", refusals: [] });

    await repairSellerLedger();

    expect(record).not.toHaveBeenCalled();
  });
});

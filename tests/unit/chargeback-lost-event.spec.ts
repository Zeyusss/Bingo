// The lost-chargeback close writes the loss onto the order's own log.
//
// The close already wrote columns: the stamp off, what the bank took, the refund it
// cancelled, the dispute's own row, the seller's debit. None of those says what happened in
// the language the rest of the service reads the order in, so the state projection never
// learned the money is disputed and a reader folding the log instead of trusting the
// snapshot saw a paid order with a figure on it.
//
// These pin the writer: the kind, the key that makes it one fact rather than two, the two
// shapes of key - the dispute's own id when the order has one, the close when it does not -
// and which client carried the append.
const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("@packages/libs/prisma", () => {
  // Two clients, because the real one is two: the base client the route reads with outside
  // the transaction, and the transaction client its callback is handed. The append has to
  // go to the second one - an append on the base client is not atomic with the close, and a
  // double that runs the callback with the base client cannot see the difference. These
  // cases assert on which client carried it, so the fake keeps them apart.
  const base: any = {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    // The close names the dispute it records and the figure is recomputed from the seller ledger
    // (row 2054), so the recompute's ledger read has to answer. Empty: a case that wants a figure
    // supplies its own debits.
    ledger_entries: { findMany: jest.fn(async () => []) },
    chargeback_disputes: {
      findFirst: jest.fn(),
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    order_cases: { count: jest.fn().mockResolvedValue(0) },
    // On the base client too, so a writer that reaches for the wrong one is caught by the
    // assertion on which client was called, not by a missing model.
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "507f1f77bcf86cd799439011": 3 }),
    order_events: {
      // The log, for the writer's fallback: a row past version 0 whose snapshot
      // this build cannot read folds its events rather than starting from the identity.
      findMany: jest.fn(async () => []),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
  };
  const tx: any = {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    // The recompute reads the seller ledger inside the same transaction (row 2054): the close names the
    // dispute and the figure is derived from the debits, so this handle needs the read too.
    ledger_entries: { findMany: jest.fn(async () => []) },
    chargeback_disputes: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    order_cases: { count: jest.fn().mockResolvedValue(0) },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "507f1f77bcf86cd799439011": 3 }),
    order_events: {
      // The log, for the writer's fallback: a row past version 0 whose snapshot
      // this build cannot read folds its events rather than starting from the identity.
      findMany: jest.fn(async () => []),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
  };
  base.$transaction = jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx)));
  base.__tx = tx;
  return { __esModule: true, default: base };
});
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));
const refundStateAtProvider = jest.fn();
const disputeStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  disputeStateAtProvider: (...a: any[]) => disputeStateAtProvider(...a),
}));
// The ledger writer is proved in its own specs. What matters here is that it does not
// swallow the append: the event and the debit are the same commit.
const syncSellerLedgerInTransaction = jest.fn();
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: (...a: any[]) => syncSellerLedgerInTransaction(...a),
}));

import prisma from "@packages/libs/prisma";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { EMPTY_ORDER_STATE, applyOrderEvent } from "@packages/utils/order-state";
import { closeLostChargeback } from "../../apps/order-service/src/controllers/order/reconciliation";

const db = prisma as any;
const tx = db.__tx;
const ORDER_ID = "507f1f77bcf86cd799439011";
const DISPUTE_ID = "dp_1";
const STAMP = new Date("2026-12-06T08:00:00.000Z");

const lostChargebackOrder = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  status: "Paid",
  shopId: "shop-1",
  userId: "buyer-1",
  isDeleted: false,
  total: 487,
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  refundStatus: "disputed",
  refundedMinor: 0,
  needsReconciliationAt: STAMP,
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  ...over,
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (
  order: any = lostChargebackOrder({ chargebackDisputeId: DISPUTE_ID }),
  body: Record<string, any> = { reason: "Stripe shows the dispute closed as lost", amountMinor: 48700 },
) => {
  db.orders.findUnique.mockResolvedValue(order);
  const res = makeRes();
  const next = jest.fn();
  await closeLostChargeback(
    { params: { orderId: ORDER_ID }, body, user: { id: "admin-1", role: "admin" }, requestId: "req-1" } as any,
    res,
    next,
  );
  return { res, next };
};

const statusOf = (res: any) => (res.status.mock.calls.length ? res.status.mock.calls[0][0] : null);
const appended = () => tx.order_events.create.mock.calls.map((c: any[]) => c[0].data);

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.order_events.findUnique.mockResolvedValue(null);
  db.order_events.create.mockImplementation(async (args: any) => args?.data ?? {});
  db.chargeback_disputes.findFirst.mockResolvedValue({ state: "lost" });
  db.chargeback_disputes.updateMany.mockResolvedValue({ count: 1 });
  db.audit_logs.create.mockResolvedValue({});
  db.order_cases.count.mockResolvedValue(0);
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
  tx.chargeback_disputes.updateMany.mockResolvedValue({ count: 1 });
  tx.orders.findUnique.mockResolvedValue({ stateVersion: 3, stateProjection: null });
  tx.order_events.findUnique.mockResolvedValue(null);
  tx.order_events.create.mockImplementation(async (args: any) => args?.data ?? {});
  tx.audit_logs.create.mockResolvedValue({});
  tx.order_cases.count.mockResolvedValue(0);
  refundStateAtProvider.mockReset();
  disputeStateAtProvider.mockReset();
  syncSellerLedgerInTransaction.mockReset();
  syncSellerLedgerInTransaction.mockResolvedValue({ written: [], dropped: null, refusals: [] });
});

describe("the loss on the order's log", () => {
  it("records the loss on the dispute the bank decided", async () => {
    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(statusOf(res)).toBe(200);
    expect(appended()).toHaveLength(1);
    const event = appended()[0];
    expect(event.kind).toBe("chargeback_lost");
    // The key is the fact: the dispute's own id is what the provider path keys the same
    // loss on, so a row whose closed event did arrive finds its row instead of appending a
    // second one. See chargeback-writes-sweep.spec.ts for that writer's own key.
    expect(event.idempotencyKey).toBe(`chargeback_lost:${ORDER_ID}:dispute:${DISPUTE_ID}`);
    // The person recording it: on this path nothing arrived from the provider to tell us.
    expect(event.actorType).toBe("admin");
    expect(event.actorId).toBe("admin-1");
    expect(event.orderId).toBe(ORDER_ID);
    expect(event.data).toEqual({ disputeId: DISPUTE_ID, amountMinor: 48700 });
  });

  it("keys a close with no dispute behind it on the close itself", async () => {
    const { res, next } = await call(lostChargebackOrder({ chargebackDisputeId: null }));

    expect(next).not.toHaveBeenCalled();
    expect(statusOf(res)).toBe(200);
    expect(appended()).toHaveLength(1);
    const event = appended()[0];
    // No dispute id to name, so the close is what caused the fact. Nothing parses a
    // discriminator, so the second shape is free to differ from the first.
    expect(event.idempotencyKey).toBe(`chargeback_lost:${ORDER_ID}:close:${ORDER_ID}`);
    expect(event.data).toEqual({ disputeId: null, amountMinor: 48700 });
  });

  it("appends nothing when the provider already recorded the same loss", async () => {
    // The webhook saw the bank's closed event: the row is on the log under the same key,
    // and the close is a person recording the same fact a second time. One fact, one row.
    // The courtesy read answers with the row's seq, which is how the writer says "found",
    // as against a claim that matched nothing.
    tx.order_events.findUnique.mockResolvedValue({ seq: 4 });

    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(statusOf(res)).toBe(200);
    expect(appended()).toHaveLength(0);
    // The close's own write still moved: it names the dispute it recorded, and the figure follows from the
    // ledger below (row 2054) - the event is the log's record, not the guard.
    expect(tx.orders.updateMany.mock.calls[0][0].data.chargebackLossIds).toEqual({ push: [expect.any(String)] });
  });

  it("a second close writes nothing at all", async () => {
    // The row as the first close left it: no stamp, so the route refuses before it opens a
    // transaction. That refusal is what makes the close happen once; the event does not
    // have to be the thing that stops it.
    const { res, next } = await call(lostChargebackOrder({ chargebackDisputeId: DISPUTE_ID, needsReconciliationAt: null }));

    expect(next).not.toHaveBeenCalled();
    expect(statusOf(res)).toBe(409);
    expect(appended()).toHaveLength(0);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("folds the order's money to disputed", async () => {
    // The reason the event exists: a reader folding the log, or one whose snapshot is not
    // current, has to arrive at the same money state the columns carry. The fold is driven
    // by the row this close actually appended, not by a fixture of what it should say.
    await call();
    const event = appended()[0];
    const folded = applyOrderEvent(EMPTY_ORDER_STATE, {
      kind: event.kind,
      data: event.data,
    } as any);
    expect(folded.moneyState).toBe("disputed");
  });

  it("appends on the transaction client, after the close's own write", async () => {
    await call();

    // The point of the case: the append is on the transaction client, not the base client.
    // An append that lands on the base client commits on its own and survives a rollback of
    // the close, which is the split this patch exists to close.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(appended()).toHaveLength(1);
    expect(db.order_events.create).not.toHaveBeenCalled();
    // And inside the transaction it comes after the close's write, so the claim it makes is
    // on the row that write left.
    const closeWrite = tx.orders.updateMany.mock.invocationCallOrder[0];
    const append = tx.order_events.create.mock.invocationCallOrder[0];
    expect(closeWrite).toBeLessThan(append);
  });

  it("takes the close down when the log refuses the append", async () => {
    // A close that recorded the loss on the order and not on its log is the state this
    // patch removes, so an append that fails must fail the close rather than be swallowed.
    tx.order_events.create.mockRejectedValue(new Error("E11000 duplicate key"));

    const { res, next } = await call();

    expect(statusOf(res)).toBeNull();
    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message)).toContain("E11000");
  });

  it("takes the close down when the log's claim matches nothing", async () => {
    // A count of 0 is two states: found (seq non-null, the provider's row, covered above)
    // and missed (seq null, nothing appended). A missed claim leaves the loss on the order
    // and not on its log, so it rolls the close back rather than returning a 200.
    // The claim that misses is the log's own projection write, not the close's write and not
    // the disputed stamp's un-set: it is the only write that carries the folded snapshot, and
    // the only one whose claim is on a row with no stamp.
    tx.orders.updateMany.mockImplementation(async (args: any) => {
      const where = args?.where ?? {};
      const data = args?.data ?? {};
      if (where.needsReconciliationAt === null && data.stateProjection !== undefined) return { count: 0 };
      return { count: 1 };
    });

    const { res, next } = await call();

    expect(statusOf(res)).toBeNull();
    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message)).toContain("matched nothing");
    expect(appended()).toHaveLength(0);
  });
});
